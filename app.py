from flask import Flask, render_template, request, jsonify, session
import chess
import chess.engine
import os
import secrets
import time
import uuid
import threading
from werkzeug.middleware.proxy_fix import ProxyFix

app = Flask(__name__)

# Used to sign the cookie that tells the server which player is which.
# render.yaml generates SECRET_KEY on the host. Without one we use a random key,
# never a fixed one: this code is public, so anyone could forge cookies with it.
app.secret_key = os.environ.get("SECRET_KEY") or secrets.token_hex(32)

# Set PRODUCTION=1 on the public site (HTTPS, behind the host's proxy)
PRODUCTION = os.environ.get("PRODUCTION") == "1"
app.config.update(
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=PRODUCTION,
    MAX_CONTENT_LENGTH=16 * 1024,   # our requests are tiny
)
if PRODUCTION:
    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)

# Locally on Windows this finds stockfish.exe next to app.py.
# On a Linux host, set STOCKFISH_PATH (e.g. /usr/games/stockfish).
STOCKFISH_PATH = os.environ.get(
    "STOCKFISH_PATH", os.path.join(os.path.dirname(__file__), "stockfish.exe")
)

# White starts with only a king; every other white piece must be bought.
# Black has the full standard set (and keeps its castling rights).
START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/8/4K3 w kq - 0 1"

START_MONEY = 500_000
BOT_ELO = 3200

# Piece costs
PIECE_COSTS = {
    'p': 10_000,   # Pawn
    'n': 30_000,   # Knight
    'b': 30_000,   # Bishop
    'r': 50_000,   # Rook
    'q': 90_000,   # Queen
}

TAKEBACK_COST = 20_000

# Bought pawns may only be placed on these ranks (0-indexed: 1 = rank 2, 2 = rank 3).
# Without this, a $10,000 pawn dropped on the 7th rank promotes to a free queen.
PAWN_BUY_RANKS = (1, 2)
REVIVE_COST = 50_000
MAX_CUSTOM_MONEY = 100_000_000

# Stockfish crashes on positions with more than 32 pieces.
MAX_PIECES = 32

# ---------- Budget Ladder mode ----------
# 4 stages against Stockfish. Each stage restarts from a lone king with a bigger
# budget, and uses its own (much cheaper) price list.
LADDER_STAGES = [10, 100, 1_000, 10_000]
LADDER_PIECE_COSTS = {
    'p': 10,
    'n': 30,
    'b': 30,
    'r': 60,
    'q': 150,
}
LADDER_TAKEBACK_COST = 100
LADDER_REVIVE_COST = 250
FREEZE_COST = 250
NUKE_COST = 2_500

# ---------- Rent Mode ----------
# Standard chess, no shop. The "tenant" earns money only from captures and
# checks, and owes rent every RENT_INTERVAL of their own moves. Can't pay?
# Their most expensive pieces get repossessed.
RENT_STAGES = [
    {'label': 'Stage 1: Broke Tenant', 'player_money': 25_000, 'bot_money': 0, 'bot_pays_rent': False},
    {'label': 'Stage 2: Getting By', 'player_money': 200_000, 'bot_money': 0, 'bot_pays_rent': False},
    {'label': 'Stage 3: Landlord', 'player_money': 10_000_000, 'bot_money': 25_000, 'bot_pays_rent': True},
]
RENT_INTERVAL = 5
BASE_RENT = 50_000
RENT_INCREMENT = 25_000
CHECK_REWARD = 10_000
CAPTURE_REWARDS = {
    chess.PAWN: 5_000,
    chess.KNIGHT: 15_000,
    chess.BISHOP: 15_000,
    chess.ROOK: 25_000,
    chess.QUEEN: 45_000,
}
# Most expensive first - this is also the order pieces are repossessed in.
REPO_ORDER = [
    (chess.QUEEN, 45_000),
    (chess.ROOK, 25_000),
    (chess.BISHOP, 15_000),
    (chess.KNIGHT, 15_000),
    (chess.PAWN, 5_000),
]

# ---------- Even More Pay To Win mode ----------
# Classic rules and pieces, plus a shop full of powers. Tune the prices here.
PREMIUM_STEAL_COSTS = {
    'p': 20_000,
    'n': 60_000,
    'b': 60_000,
    'r': 100_000,
    'q': 180_000,
}
PREMIUM_TELEPORT_COST = 100_000
PREMIUM_DOUBLE_MOVE_COST = 60_000
PREMIUM_BRIBE_COST = 100_000
PREMIUM_NUKE_COST = 200_000

# Game modes. 'income' is paid to the player after every move they make,
# on top of the move-quality reward.
MODES = {
    # max_buys_per_turn: None = unlimited. Set to None on 'broke' to turn the cap off.
    # reward_scale: multiplier on the move-quality reward (1.0 = normal).
    'classic': {'label': 'Classic', 'money': START_MONEY, 'income': 0,
                'reward_scale': 1.0, 'max_buys_per_turn': None},
    'broke':   {'label': 'Broke Mode', 'money': 0, 'income': 6_000,
                'reward_scale': 0.5, 'max_buys_per_turn': 1},
    # No move rewards and no income: you win inside the stage's budget.
    'ladder':  {'label': 'Budget Ladder', 'money': LADDER_STAGES[0], 'income': 0,
                'reward_scale': 0.0, 'max_buys_per_turn': None},
    'premium': {'label': 'Even More Pay To Win', 'money': START_MONEY, 'income': 0,
                'reward_scale': 1.0, 'max_buys_per_turn': None},
    # Rent Mode has its own move handling (see play_rent_move).
    'rent':    {'label': 'Rent Mode', 'money': RENT_STAGES[0]['player_money'], 'income': 0,
                'reward_scale': 0.0, 'max_buys_per_turn': None},
}

# Modes where Freeze / Double Move and the Orbital Nuke can be bought
POWER_MODES = ('ladder', 'premium')

# ---------- Per-player game state ----------
# Every visitor gets their own game, found through a cookie.
games = {}
games_lock = threading.Lock()
GAME_TTL_SECONDS = 2 * 60 * 60   # forget games idle for 2 hours
MAX_GAMES = 5_000                # past this, the longest-idle game is dropped

# Limit how many Stockfish processes run at once, so a burst of players can't
# freeze a small server. Others wait their turn. Each needs roughly 300 MB.
engine_slots = threading.Semaphore(int(os.environ.get("MAX_ENGINES", "2")))

# Stockfish is slow to start, so finished engines are kept for the next move.
idle_engines = []


def acquire_engine():
    """A ready Stockfish. Call while holding engine_slots."""
    while idle_engines:
        engine = idle_engines.pop()
        if not engine.protocol.returncode.done():
            return engine
        engine.close()
    engine = chess.engine.SimpleEngine.popen_uci(STOCKFISH_PATH, timeout=30)
    try:
        engine.configure({"Threads": 1, "Hash": 16})
    except chess.engine.EngineError:
        pass
    return engine


def release_engine(engine, broken=False):
    """Keep the engine for the next move, or throw it away if it misbehaved."""
    if broken or engine.protocol.returncode.done():
        engine.close()
    else:
        idle_engines.append(engine)


def fresh_state(board=None, money=START_MONEY):
    b = board if board is not None else chess.Board(START_FEN)
    return {
        'board': b,
        'money': money,
        'history': [b.fen()],
    }


def new_game():
    g = fresh_state()
    g['mode'] = 'classic'
    g['income'] = 0
    g['buys_this_turn'] = 0
    g['ladder_stage'] = 1
    g['freeze_active'] = False
    reset_premium(g)
    g['rent_stage'] = 1
    g['bot_money'] = 0
    g['rent_history'] = []
    g['custom_start'] = None
    g['last_seen'] = time.time()
    g['lock'] = threading.Lock()
    return g


def reset_premium(g):
    """Clear everything Even More Pay To Win keeps track of."""
    g['spent'] = 0               # total for the receipt on the game-over screen
    g['bribe_active'] = False    # Stockfish throws its next move
    g['bonus_move_no'] = None    # move number of the free half of a Double Move


def get_game():
    """Return this visitor's game, creating one if needed."""
    now = time.time()
    with games_lock:
        # Clean out abandoned games
        for sid in [s for s, gm in games.items() if now - gm['last_seen'] > GAME_TTL_SECONDS]:
            del games[sid]

        sid = session.get('sid')
        g = games.get(sid)
        if g is None:
            if len(games) >= MAX_GAMES:
                del games[min(games, key=lambda s: games[s]['last_seen'])]
            sid = uuid.uuid4().hex
            session['sid'] = sid
            g = games[sid] = new_game()
        g['last_seen'] = now
        return g


def set_state(g, board, money):
    g['board'] = board
    g['money'] = money
    g['history'] = [board.fen()]
    g['buys_this_turn'] = 0
    g['freeze_active'] = False
    reset_premium(g)
    g['bot_money'] = 0
    g['rent_history'] = []
    g['custom_start'] = None


def start_custom_position(g, fen, money):
    """Start the current mode (and stage) from a custom position.
    Remembered in custom_start so Retry Stage brings the same setup back."""
    set_state(g, chess.Board(fen), money)
    if g['mode'] == 'rent':
        g['bot_money'] = RENT_STAGES[g['rent_stage'] - 1]['bot_money']
    g['custom_start'] = (fen, money)


def ladder_budget(g):
    """Money the current ladder attempt started with."""
    if g['custom_start']:
        return g['custom_start'][1]
    return LADDER_STAGES[g['ladder_stage'] - 1]


def moves_survived(board):
    """How many moves the player has made in the current line.
    Derived from the board, so undo/revive keep it correct automatically."""
    return board.fullmove_number - 1 + (1 if board.turn == chess.BLACK else 0)


def apply_mode(g, mode):
    """Reset the game to the starting position of the given mode."""
    cfg = MODES[mode]
    g['mode'] = mode
    g['income'] = cfg['income']
    g['ladder_stage'] = 1
    g['rent_stage'] = 1
    if mode == 'rent':
        start_rent_stage(g, 1)
    else:
        set_state(g, chess.Board(START_FEN), cfg['money'])


# ---------- Rent Mode helpers ----------

def start_rent_stage(g, stage):
    """Fresh standard board with the given stage's bankrolls."""
    cfg = RENT_STAGES[stage - 1]
    g['rent_stage'] = stage
    set_state(g, chess.Board(chess.STARTING_FEN), cfg['player_money'])
    g['bot_money'] = cfg['bot_money']


def current_rent(g):
    """Amount due on the next Rent Day."""
    return BASE_RENT + len(g['rent_history']) * RENT_INCREMENT


def rent_info(g):
    """Everything the frontend needs to draw the rent UI."""
    board = g['board']
    bot_pays = RENT_STAGES[g['rent_stage'] - 1]['bot_pays_rent']
    # Completed moves by whoever is paying rent
    tenant_moves = board.fullmove_number - 1 if bot_pays else moves_survived(board)
    return {
        'rent_stage': g['rent_stage'],
        'rent_stages': RENT_STAGES,
        'bot_pays_rent': bot_pays,
        'bot_money': g['bot_money'],
        'current_rent': current_rent(g),
        'rent_history': g['rent_history'],
        'moves_until_rent': RENT_INTERVAL - (tenant_moves % RENT_INTERVAL),
    }


def move_earnings(board, move):
    """(capture_money, check_money) the mover earns. Call BEFORE pushing."""
    capture = 0
    if board.is_en_passant(move):
        capture = CAPTURE_REWARDS[chess.PAWN]
    elif board.is_capture(move):
        capture = CAPTURE_REWARDS.get(board.piece_type_at(move.to_square), 0)
    check = CHECK_REWARD if board.gives_check(move) else 0
    return capture, check


def repossess(board, color, shortfall):
    """Remove `color`'s most valuable pieces until the shortfall is covered.

    A piece is skipped if taking it would leave its owner's King attacked
    (e.g. it was pinned): it's the other side's turn, so that position would
    be illegal and the King could simply be captured.
    Returns a list of {piece, square, owner}."""
    owner = 'white' if color == chess.WHITE else 'black'
    removed = []
    for piece_type, value in REPO_ORDER:
        for square in list(board.pieces(piece_type, color)):
            if shortfall <= 0:
                break
            piece = board.remove_piece_at(square)
            if board.is_attacked_by(not color, board.king(color)):
                board.set_piece_at(square, piece)
                continue
            shortfall -= value
            removed.append({
                'piece': chess.piece_symbol(piece_type),
                'square': chess.square_name(square),
                'owner': owner,
            })
    board.castling_rights = board.clean_castling_rights()
    board.ep_square = None
    return removed


def collect_rent(g, color, move_number):
    """Charge `color` rent, repossessing pieces if they can't cover it."""
    board = g['board']
    wallet = 'money' if color == chess.WHITE else 'bot_money'
    due = current_rent(g)
    paid = min(g[wallet], due)
    g[wallet] -= paid
    if color == chess.BLACK:
        g['money'] += paid   # the player is the landlord

    repo = []
    if paid < due:
        repo = repossess(board, color, due - paid)
        if repo:
            g['history'].append(board.fen())

    event = {
        'move': move_number,
        'owner': 'white' if color == chess.WHITE else 'black',
        'due': due,
        'paid': paid,
        'shortfall': due - paid,
        'repo_pieces': repo,
    }
    g['rent_history'].append(event)
    return event


def play_rent_move(g, move):
    """/make_move for Rent Mode. The caller holds g['lock'] and has
    already checked that the move is legal."""
    bot_pays = RENT_STAGES[g['rent_stage'] - 1]['bot_pays_rent']

    with engine_slots:
        try:
            engine = acquire_engine()
        except Exception as e:
            return jsonify({'error': 'Engine failed to start: ' + str(e)}), 500
        broken = False

        # Saved so a bot failure can undo the whole turn, rent included
        backup = (g['board'].copy(), g['money'], g['bot_money'],
                  list(g['history']), list(g['rent_history']))
        try:
            board = g['board']
            events = {
                'player_earned': 0, 'bot_earned': 0,
                'capture_earned': 0, 'check_earned': 0,
                'rent_triggered': False, 'rent_due': 0, 'rent_paid': 0,
                'repo_pieces': [],
                # In-between positions, so the browser can play the turn back slowly
                'after_player': None, 'after_bot': None, 'after_repo': None,
                'bot_move_from': None, 'bot_move_to': None,
            }

            def record_earnings(capture, check, key):
                events[key] = capture + check
                events['capture_earned'] = capture
                events['check_earned'] = check
                return capture + check

            def rent_day(color, move_number):
                event = collect_rent(g, color, move_number)
                events.update({
                    'rent_triggered': True,
                    'rent_due': event['due'],
                    'rent_paid': event['paid'],
                    'repo_pieces': event['repo_pieces'],
                    'after_repo': board.fen(),
                })

            # --- Player's move ---
            earned = move_earnings(board, move)
            board.push(move)
            g['history'].append(board.fen())
            events['after_player'] = board.fen()

            if not bot_pays:
                g['money'] += record_earnings(*earned, 'player_earned')
                white_moves = moves_survived(board)
                # Rent is settled BEFORE Stockfish picks its reply
                if white_moves % RENT_INTERVAL == 0 and not board.is_game_over():
                    rent_day(chess.WHITE, white_moves)

            # --- Bot's reply ---
            if not board.is_game_over():
                # Fresh board from the FEN so Stockfish sees the true current position
                result = engine.play(chess.Board(board.fen()), chess.engine.Limit(time=0.1))
                bot_move = result.move
                bot_earned = move_earnings(board, bot_move)
                board.push(bot_move)
                g['history'].append(board.fen())
                events.update({
                    'after_bot': board.fen(),
                    'bot_move_from': chess.square_name(bot_move.from_square),
                    'bot_move_to': chess.square_name(bot_move.to_square),
                })

                if bot_pays:
                    g['bot_money'] += record_earnings(*bot_earned, 'bot_earned')
                    black_moves = board.fullmove_number - 1
                    if black_moves % RENT_INTERVAL == 0 and not board.is_game_over():
                        rent_day(chess.BLACK, black_moves)

            response = {
                'fen': board.fen(),
                'money': g['money'],
                'move_history': g['history'],
                'moves_survived': moves_survived(board),
                'game_over': board.is_game_over(),
                'current_elo': BOT_ELO,
            }
            response.update(events)
            response.update(rent_info(g))
            if board.is_game_over():
                response['result'] = board.result()
            return jsonify(response)

        except Exception as e:
            broken = True
            (g['board'], g['money'], g['bot_money'],
             g['history'], g['rent_history']) = backup
            return jsonify({'error': 'Bot failed to move: ' + str(e)}), 500

        finally:
            release_engine(engine, broken)


def spend(g, cost):
    """Take the money and add it to the game-over receipt."""
    g['money'] -= cost
    g['spent'] += cost


def mode_costs(g):
    """Price list for the player's current mode."""
    if g['mode'] == 'premium':
        return {
            'piece_costs': PIECE_COSTS,
            'steal_costs': PREMIUM_STEAL_COSTS,
            'takeback_cost': TAKEBACK_COST,
            'revive_cost': REVIVE_COST,
            'freeze_cost': PREMIUM_DOUBLE_MOVE_COST,
            'nuke_cost': PREMIUM_NUKE_COST,
            'bribe_cost': PREMIUM_BRIBE_COST,
            'teleport_cost': PREMIUM_TELEPORT_COST,
        }
    costs = {
        'piece_costs': PIECE_COSTS,
        'takeback_cost': TAKEBACK_COST,
        'revive_cost': REVIVE_COST,
        'freeze_cost': FREEZE_COST,
        'nuke_cost': NUKE_COST,
    }
    if g['mode'] == 'ladder':
        costs.update({
            'piece_costs': LADDER_PIECE_COSTS,
            'takeback_cost': LADDER_TAKEBACK_COST,
            'revive_cost': LADDER_REVIVE_COST,
        })
    return costs


def shop_state(g):
    """Prices and shop status, sent after every purchase."""
    data = mode_costs(g)
    data['spent'] = g['spent']
    data['freeze_active'] = g['freeze_active']
    data['bribe_active'] = g['bribe_active']
    return data


def snapshot(g):
    is_ladder = g['mode'] == 'ladder'
    data = {
        'fen': g['board'].fen(),
        'money': g['money'],
        'move_history': g['history'],
        'mode': g['mode'],
        'income': g['income'],
        'moves_survived': moves_survived(g['board']),
        'ladder_stage': g['ladder_stage'],
        'ladder_budget': ladder_budget(g) if is_ladder else 0,
        'ladder_stages': LADDER_STAGES,
    }
    data.update(shop_state(g))
    data.update(rent_info(g))
    return data


def rewind_to_white_turn(g):
    """Pop at least one history entry, then keep popping until the latest
    entry is a position with White to move. Returns that board."""
    history = g['history']
    history.pop()
    while len(history) > 1 and chess.Board(history[-1]).turn == chess.BLACK:
        history.pop()
    board = chess.Board(history[-1])
    # Rewound past the free half of a Double Move: it no longer applies
    if g['bonus_move_no'] is not None and board.fullmove_number < g['bonus_move_no']:
        g['bonus_move_no'] = None
    return board


def has_mate_in_one(board):
    for move in board.legal_moves:
        board.push(move)
        mate = board.is_checkmate()
        board.pop()
        if mate:
            return True
    return False


def purchase_problem(g, new_board):
    """Why a purchase that turns the current board into new_board isn't
    allowed, or None if it's fine."""
    # White to move while already attacking Black's king is an illegal
    # position, and it crashes Stockfish.
    if new_board.is_attacked_by(chess.WHITE, new_board.king(chess.BLACK)):
        return "That would put Black's king in check on your turn"
    if g['mode'] == 'premium':
        if new_board.is_game_over():
            return 'That would end the game right now'
        # Money can't finish the game by itself: Stockfish always gets a reply.
        if has_mate_in_one(new_board) and not has_mate_in_one(g['board']):
            return "You can't buy a mate in 1!"
    return None


def throw_move(engine, board):
    """The bribed reply: the worst move that doesn't walk straight into mate."""
    infos = engine.analyse(board, chess.engine.Limit(time=0.4),
                           multipv=board.legal_moves.count())
    # Worst first, from Black's point of view
    infos.sort(key=lambda i: i['score'].pov(chess.BLACK))
    for info in infos:
        move = info['pv'][0]
        score = info['score'].pov(chess.BLACK)
        if score.is_mate() and score.mate() <= 0:
            continue
        after = board.copy(stack=False)
        after.push(move)
        if not has_mate_in_one(after):
            return move
    return infos[-1]['pv'][0]


def score_to_cp(score):
    if score.is_mate():
        return 10000 if score.mate() > 0 else -10000
    return score.score() or 0


def is_valid_drop(board_instance, piece_type, square_name):
    """Check if dropping a piece on a square is valid."""
    try:
        square = chess.parse_square(square_name)
    except (ValueError, TypeError):
        return False

    # Must be empty square
    if board_instance.piece_at(square) is not None:
        return False

    # Only on the player's turn, and not after the game has ended
    if board_instance.turn != chess.WHITE or board_instance.is_game_over():
        return False

    # Pawns can only be bought on your own side of the board
    if piece_type.lower() == 'p' and chess.square_rank(square) not in PAWN_BUY_RANKS:
        return False

    # Only allow placing own (white) pieces
    piece = chess.Piece.from_symbol(piece_type.upper())

    test_board = board_instance.copy()
    test_board.set_piece_at(square, piece)
    test_board.ep_square = None

    # NOTE: we deliberately don't use test_board.is_valid() here. It rejects
    # any position where White has more than 16 pieces / 8 pawns, which is
    # exactly what buying a piece creates.

    # Cannot place a piece that attacks the black king (it's still White's
    # turn, so that would be an illegal "opposite check" position)
    black_king = test_board.king(chess.BLACK)
    if black_king is not None and test_board.is_attacked_by(chess.WHITE, black_king):
        return False

    return True


def build_custom_board(placement):
    """Build a White-to-move board from a FEN piece-placement string.
    Returns (board, None) on success or (None, error_message)."""
    try:
        b = chess.Board(f"{placement} w - - 0 1")
    except ValueError:
        return None, 'Invalid board layout'

    # Castling rights are only kept where king and rook sit on their home squares
    b.castling_rights = chess.BB_CORNERS
    b.castling_rights = b.clean_castling_rights()
    b.ep_square = None

    for color, name in ((chess.WHITE, 'White'), (chess.BLACK, 'Black')):
        count = len(b.pieces(chess.KING, color))
        if count != 1:
            return None, f'{name} needs exactly one king (found {count})'

    if len(b.piece_map()) > MAX_PIECES:
        return None, f'Too many pieces ({MAX_PIECES} max)'

    if b.pawns & (chess.BB_RANK_1 | chess.BB_RANK_8):
        return None, 'Pawns cannot be on the first or last rank'

    # White moves first, so Black's king must not already be attacked
    if b.is_attacked_by(chess.WHITE, b.king(chess.BLACK)):
        return None, "Black's king can't be in check when it's White's turn"

    if b.is_checkmate():
        return None, 'White is already checkmated in this position'
    if b.is_stalemate():
        return None, 'White has no legal moves (stalemate) in this position'
    if b.is_insufficient_material():
        return None, 'Not enough material to play on - add more pieces'

    return b, None


@app.before_request
def require_live_game():
    """Games are lost when the server restarts or after 2 idle hours. Say so,
    instead of applying the player's move to a brand-new game."""
    if (request.method == 'POST' and request.endpoint != 'start_mode'
            and session.get('sid') not in games):
        return jsonify({'error': 'Your game has expired - refresh the page to start a new one'}), 410


@app.route('/healthz')
def healthz():
    """For the host's health checks. Doesn't create a game."""
    return 'ok'


@app.route('/')
def index():
    g = get_game()
    with g['lock']:
        apply_mode(g, 'classic')   # the menu overlay then lets the player pick a mode
    return render_template('index.html')


@app.route('/get_state', methods=['GET'])
def get_state():
    g = get_game()
    with g['lock']:
        return jsonify(snapshot(g))


@app.route('/make_move', methods=['POST'])
def make_move():
    g = get_game()
    data = request.get_json(silent=True) or {}
    source = data.get('from')
    target = data.get('to')
    promotion = data.get('promotion', 'q')

    with g['lock']:
        board = g['board']

        # Build move (try with promotion first, fall back to plain)
        try:
            move = chess.Move.from_uci(f"{source}{target}{promotion}")
        except ValueError:
            try:
                move = chess.Move.from_uci(f"{source}{target}")
            except ValueError:
                return jsonify({'error': 'Illegal move'}), 400

        if move not in board.legal_moves:
            try:
                move = chess.Move.from_uci(f"{source}{target}")
            except ValueError:
                return jsonify({'error': 'Illegal move'}), 400
            if move not in board.legal_moves:
                return jsonify({'error': 'Illegal move'}), 400

        if g['mode'] == 'rent':
            return play_rent_move(g, move)

        # IMPORTANT: hand the engine boards built from the FEN, never boards that carry
        # our move stack. python-chess tells Stockfish "root position + all moves", so
        # anything that changes the board without a normal move (bought pieces, Freeze
        # flipping the turn, Nuke) makes that history disagree with the real position.
        # Stockfish then answers for the wrong position, which causes illegal-move errors
        # and long stalls.
        board_before = chess.Board(board.fen())

        # Freeze ability: this move won't be answered by Stockfish.
        frozen = bool(g.get('freeze_active')) and g['mode'] in POWER_MODES
        if frozen:
            probe = board_before.copy()
            probe.push(move)
            # A frozen Black king left in check would let White capture it next move.
            if probe.is_check() and not probe.is_checkmate():
                return jsonify({'error': "Can't give check on the first move of a Double Move"
                                if g['mode'] == 'premium' else
                                "Can't give check while Stockfish is frozen"}), 400

        # The free half of a Double Move can't be the winning move
        if g['mode'] == 'premium' and g['bonus_move_no'] == board.fullmove_number:
            probe = board_before.copy()
            probe.push(move)
            if probe.is_checkmate():
                return jsonify({'error': "A bonus move can't be checkmate!"}), 400

        with engine_slots:
            # Open ONE engine: evaluate player's move quality, then let it reply
            try:
                engine = acquire_engine()
            except Exception as e:
                return jsonify({'error': 'Engine failed to start: ' + str(e)}), 500
            broken = False

            try:
                # --- Evaluate player's move quality ---
                try:
                    info_before = engine.analyse(board_before, chess.engine.Limit(time=0.1))
                    score_before = info_before['score'].pov(chess.WHITE)

                    board_after = board_before.copy()
                    board_after.push(move)

                    if board_after.is_checkmate():
                        quality, reward = 'excellent', 5000
                    else:
                        info_after = engine.analyse(board_after, chess.engine.Limit(time=0.1))
                        score_after = info_after['score'].pov(chess.WHITE)
                        diff = score_to_cp(score_before) - score_to_cp(score_after)

                        if diff <= -100:
                            quality, reward = 'brilliant', 5000
                        elif diff <= 20:
                            quality, reward = 'excellent', 3000
                        elif diff <= 50:
                            quality, reward = 'good', 2000
                        elif diff <= 150:
                            quality, reward = 'inaccuracy', 1000
                        elif diff <= 300:
                            quality, reward = 'mistake', 500
                        else:
                            quality, reward = 'blunder', 0
                except Exception:
                    broken = True
                    quality, reward = 'good', 1500

                # --- Apply player's move ---
                board.push(move)
                g['history'].append(board.fen())
                reward = int(reward * MODES[g['mode']].get('reward_scale', 1.0))
                income = g['income']
                g['money'] += reward + income
                g['buys_this_turn'] = 0

                response = {
                    'fen': board.fen(),
                    'quality': quality,
                    'reward': reward,
                    'income': income,
                    'moves_survived': moves_survived(board),
                    'money': g['money'],
                    'player_move': {'from': source, 'to': target},
                    'move_history': g['history'],
                }

                # Game over after player's move?
                if board.is_game_over():
                    response.update({
                        'game_over': True,
                        'result': board.result(),
                        'current_elo': BOT_ELO,
                    })
                    return jsonify(response)

                # --- Frozen: skip the bot's reply, White moves again ---
                if frozen:
                    board.turn = chess.WHITE
                    board.ep_square = None
                    board.fullmove_number += 1
                    g['freeze_active'] = False
                    g['bonus_move_no'] = board.fullmove_number
                    g['buys_this_turn'] = 0
                    g['history'].append(board.fen())
                    response.update({
                        'fen': board.fen(),
                        'frozen': True,
                        'freeze_active': False,
                        'current_elo': BOT_ELO,
                        'game_over': board.is_game_over(),
                        'moves_survived': moves_survived(board),
                        'money': g['money'],
                        'move_history': g['history'],
                    })
                    if board.is_game_over():
                        response['result'] = board.result()
                    return jsonify(response)

                # --- Bot's reply (same engine) ---
                try:
                    # Fresh board from the FEN so Stockfish sees the true current position
                    bot_board = chess.Board(board.fen())
                    # A bribe is kept for later if Stockfish only has one legal move
                    bribed = g['bribe_active'] and bot_board.legal_moves.count() > 1
                    if bribed:
                        bot_move = throw_move(engine, bot_board)
                    else:
                        bot_move = engine.play(bot_board, chess.engine.Limit(time=0.1)).move
                    board.push(bot_move)
                    if bribed:
                        g['bribe_active'] = False
                    g['history'].append(board.fen())
                    bot_from = chess.square_name(bot_move.from_square)
                    bot_to = chess.square_name(bot_move.to_square)
                except Exception as e:
                    broken = True
                    # Roll back the player's move so state stays consistent
                    board.pop()
                    g['history'].pop()
                    g['money'] -= reward + income
                    return jsonify({'error': 'Bot failed to move: ' + str(e)}), 500

                response.update({
                    'fen': board.fen(),  # position AFTER the bot's reply
                    'bot_move_from': bot_from,
                    'bot_move_to': bot_to,
                    'bribed': bribed,
                    'bribe_active': g['bribe_active'],
                    'current_elo': BOT_ELO,
                    'game_over': board.is_game_over(),
                    'moves_survived': moves_survived(board),
                    'money': g['money'],
                    'move_history': g['history'],
                })

                if board.is_game_over():
                    response['result'] = board.result()

                return jsonify(response)

            finally:
                release_engine(engine, broken)


@app.route('/buy_piece', methods=['POST'])
def buy_piece():
    g = get_game()
    data = request.get_json(silent=True) or {}
    piece_type = str(data.get('piece_type', 'q')).lower()
    square_name = data.get('square')

    with g['lock']:
        if g['mode'] == 'rent':
            return jsonify({'error': 'No shop in Rent Mode'}), 400

        board = g['board']
        costs = mode_costs(g)['piece_costs']

        if piece_type not in costs:
            return jsonify({'error': 'Invalid piece type'}), 400

        limit = MODES[g['mode']].get('max_buys_per_turn')
        if limit is not None and g['buys_this_turn'] >= limit:
            return jsonify({'error': f'Only {limit} purchase per turn - make a move first'}), 400

        cost = costs[piece_type]
        if g['money'] < cost:
            return jsonify({'error': 'Insufficient funds'}), 400

        if piece_type == 'p':
            try:
                pawn_rank = chess.square_rank(chess.parse_square(square_name))
            except (ValueError, TypeError):
                pawn_rank = None
            if pawn_rank is not None and pawn_rank not in PAWN_BUY_RANKS:
                return jsonify({'error': 'Pawns can only be bought on ranks 2-3'}), 400

        if len(board.piece_map()) >= MAX_PIECES:
            return jsonify({'error': f'The board is full ({MAX_PIECES} pieces max)'}), 400

        if not is_valid_drop(board, piece_type, square_name):
            return jsonify({'error': 'Invalid placement'}), 400

        square = chess.parse_square(square_name)
        piece = chess.Piece.from_symbol(piece_type.upper())
        new_board = board.copy()
        new_board.set_piece_at(square, piece)
        new_board.ep_square = None
        if g['mode'] == 'premium':
            problem = purchase_problem(g, new_board)
            if problem:
                return jsonify({'error': problem}), 400

        g['board'] = board = new_board
        spend(g, cost)
        g['buys_this_turn'] += 1

        g['history'].append(board.fen())

        return jsonify({
            **shop_state(g),
            'fen': board.fen(),
            'money': g['money'],
            'cost': cost,
            'piece_type': piece_type,
            'square': square_name,
            'game_over': board.is_game_over(),
            'move_history': g['history'],
        })


@app.route('/undo_move', methods=['POST'])
def undo_move():
    g = get_game()
    with g['lock']:
        if g['mode'] == 'rent':
            return jsonify({'error': 'No undo in Rent Mode'}), 400

        cost = mode_costs(g)['takeback_cost']
        if g['money'] < cost:
            return jsonify({'error': 'Insufficient funds'}), 400

        if len(g['history']) < 2:
            return jsonify({'error': 'Cannot undo'}), 400

        g['board'] = rewind_to_white_turn(g)
        spend(g, cost)
        g['buys_this_turn'] = 0

        return jsonify({
            **shop_state(g),
            'fen': g['board'].fen(),
            'money': g['money'],
            'cost': cost,
            'moves_survived': moves_survived(g['board']),
            'move_history': g['history'],
        })


@app.route('/revive', methods=['POST'])
def revive():
    g = get_game()
    with g['lock']:
        if g['mode'] == 'rent':
            return jsonify({'error': 'No revive in Rent Mode'}), 400

        cost = mode_costs(g)['revive_cost']
        if g['money'] < cost:
            return jsonify({'error': 'Insufficient funds'}), 400

        if len(g['history']) < 3 or not g['board'].is_checkmate():
            return jsonify({'error': 'Cannot revive'}), 400

        # Undo bot's checkmating move and player's preceding move
        g['board'] = rewind_to_white_turn(g)
        spend(g, cost)
        g['buys_this_turn'] = 0

        return jsonify({
            **shop_state(g),
            'fen': g['board'].fen(),
            'money': g['money'],
            'cost': cost,
            'moves_survived': moves_survived(g['board']),
            'move_history': g['history'],
        })


@app.route('/start_custom', methods=['POST'])
def start_custom():
    """Restart the current mode (any mode, same stage) from a user-built
    position (White to move) and a user-chosen bankroll."""
    g = get_game()
    data = request.get_json(silent=True) or {}

    placement = str(data.get('placement', '')).split(' ')[0]
    try:
        money = int(data.get('money', START_MONEY))
    except (TypeError, ValueError):
        return jsonify({'error': 'Starting money must be a whole number'}), 400
    if not 0 <= money <= MAX_CUSTOM_MONEY:
        return jsonify({'error': f'Starting money must be between 0 and {MAX_CUSTOM_MONEY:,}'}), 400

    new_board, error = build_custom_board(placement)
    if error:
        return jsonify({'error': error}), 400

    with g['lock']:
        start_custom_position(g, new_board.fen(), money)
        return jsonify(snapshot(g))


@app.route('/start_mode', methods=['POST'])
def start_mode():
    """Start a fresh game in the chosen mode (any key of MODES)."""
    g = get_game()
    data = request.get_json(silent=True) or {}
    mode = data.get('mode')
    if mode not in MODES:
        return jsonify({'error': 'Unknown mode'}), 400

    with g['lock']:
        apply_mode(g, mode)
        return jsonify(snapshot(g))


# ---------- Budget Ladder endpoints ----------

def ladder_guard(g):
    """Return an error response unless the player is in Budget Ladder mode."""
    if g['mode'] != 'ladder':
        return jsonify({'error': 'Only available in Budget Ladder mode'}), 400
    return None


def ability_guard(g, modes=POWER_MODES):
    """Abilities need the right mode, White to move, and a game still in progress."""
    if g['mode'] not in modes:
        return jsonify({'error': 'Not available in this mode'}), 400
    if g['board'].turn != chess.WHITE or g['board'].is_game_over():
        return jsonify({'error': 'Not available right now'}), 400
    return None


def buy_board_power(g, cost, new_board, **extra):
    """Charge for a power that changes the board, if the result is allowed."""
    if g['money'] < cost:
        return jsonify({'error': 'Insufficient funds'}), 400
    new_board.castling_rights = new_board.clean_castling_rights()
    new_board.ep_square = None
    problem = purchase_problem(g, new_board)
    if problem:
        return jsonify({'error': problem}), 400

    g['board'] = new_board
    spend(g, cost)
    g['history'].append(new_board.fen())
    return jsonify({
        **shop_state(g),
        'fen': new_board.fen(),
        'money': g['money'],
        'cost': cost,
        'game_over': new_board.is_game_over(),
        'moves_survived': moves_survived(new_board),
        'move_history': g['history'],
        **extra,
    })


def buy_token(g, flag, cost):
    """Charge for a power that waits for the next move."""
    if g[flag]:
        return jsonify({'error': 'Already active - make your move'}), 400
    if g['money'] < cost:
        return jsonify({'error': 'Insufficient funds'}), 400
    spend(g, cost)
    g[flag] = True
    return jsonify({
        **shop_state(g),
        'fen': g['board'].fen(),
        'money': g['money'],
        'cost': cost,
        'move_history': g['history'],
    })


@app.route('/use_freeze', methods=['POST'])
def use_freeze():
    """Freeze (ladder) / Double Move (premium): Stockfish doesn't answer the
    player's next move."""
    g = get_game()
    with g['lock']:
        return ability_guard(g) or buy_token(
            g, 'freeze_active', mode_costs(g)['freeze_cost'])


@app.route('/use_bribe', methods=['POST'])
def use_bribe():
    """Stockfish throws its next move."""
    g = get_game()
    with g['lock']:
        return ability_guard(g, ('premium',)) or buy_token(
            g, 'bribe_active', mode_costs(g)['bribe_cost'])


@app.route('/use_nuke', methods=['POST'])
def use_nuke():
    """Remove every Black piece except the king from the 3x3 area around a square."""
    g = get_game()
    data = request.get_json(silent=True) or {}
    try:
        center = chess.parse_square(str(data.get('square', '')))
    except ValueError:
        return jsonify({'error': 'Invalid square'}), 400

    with g['lock']:
        err = ability_guard(g)
        if err:
            return err

        board = g['board'].copy()
        targets = [sq for sq in chess.SQUARES
                   if chess.square_distance(sq, center) <= 1
                   and board.color_at(sq) == chess.BLACK
                   and board.piece_type_at(sq) != chess.KING]

        # Don't charge for hitting an area with nothing to destroy
        if not targets:
            return jsonify({'error': 'No Black pieces to nuke there'}), 400

        for sq in targets:
            board.remove_piece_at(sq)
        return buy_board_power(g, mode_costs(g)['nuke_cost'], board,
                               square=chess.square_name(center),
                               destroyed=[chess.square_name(s) for s in targets])


@app.route('/steal_piece', methods=['POST'])
def steal_piece():
    """Buy one of Stockfish's pieces: it switches sides where it stands."""
    g = get_game()
    data = request.get_json(silent=True) or {}
    try:
        square = chess.parse_square(str(data.get('square', '')))
    except ValueError:
        return jsonify({'error': 'Invalid square'}), 400

    with g['lock']:
        err = ability_guard(g, ('premium',))
        if err:
            return err

        board = g['board'].copy()
        piece = board.piece_at(square)
        if piece is None or piece.color != chess.BLACK:
            return jsonify({'error': "Pick one of Stockfish's pieces"}), 400
        if piece.piece_type == chess.KING:
            return jsonify({'error': 'The king is not for sale!'}), 400
        # A stolen pawn on rank 7 would become a queen on the very next move
        if piece.piece_type == chess.PAWN and chess.square_rank(square) == 6:
            return jsonify({'error': "Pawns on rank 7 aren't for sale"}), 400

        symbol = chess.piece_symbol(piece.piece_type)
        board.set_piece_at(square, chess.Piece(piece.piece_type, chess.WHITE))
        return buy_board_power(g, mode_costs(g)['steal_costs'][symbol], board,
                               square=chess.square_name(square), piece_type=symbol)


@app.route('/teleport_piece', methods=['POST'])
def teleport_piece():
    """Move one of the player's own pieces to any empty square, without using a turn."""
    g = get_game()
    data = request.get_json(silent=True) or {}
    try:
        source = chess.parse_square(str(data.get('from', '')))
        target = chess.parse_square(str(data.get('to', '')))
    except ValueError:
        return jsonify({'error': 'Invalid square'}), 400

    with g['lock']:
        err = ability_guard(g, ('premium',))
        if err:
            return err

        board = g['board'].copy()
        piece = board.piece_at(source)
        if piece is None or piece.color != chess.WHITE:
            return jsonify({'error': 'Pick one of your own pieces'}), 400
        if board.piece_at(target) is not None:
            return jsonify({'error': 'Teleport to an empty square'}), 400
        if piece.piece_type == chess.PAWN and chess.square_rank(target) not in PAWN_BUY_RANKS:
            return jsonify({'error': 'Pawns can only teleport to ranks 2-3'}), 400

        board.remove_piece_at(source)
        board.set_piece_at(target, piece)
        if piece.piece_type == chess.KING and board.is_attacked_by(chess.BLACK, target):
            return jsonify({'error': "Your king can't teleport into check"}), 400
        return buy_board_power(g, mode_costs(g)['teleport_cost'], board)


@app.route('/next_ladder_stage', methods=['POST'])
def next_ladder_stage():
    """Advance to the next ladder stage: fresh board, bigger budget."""
    g = get_game()
    with g['lock']:
        err = ladder_guard(g)
        if err:
            return err
        if g['ladder_stage'] >= len(LADDER_STAGES):
            return jsonify({'error': 'Already on the final stage'}), 400

        g['ladder_stage'] += 1
        set_state(g, chess.Board(START_FEN), LADDER_STAGES[g['ladder_stage'] - 1])
        return jsonify(snapshot(g))


@app.route('/retry_ladder_stage', methods=['POST'])
def retry_ladder_stage():
    """Restart the current ladder stage (or the custom setup being played)."""
    g = get_game()
    with g['lock']:
        err = ladder_guard(g)
        if err:
            return err

        if g['custom_start']:
            start_custom_position(g, *g['custom_start'])
        else:
            set_state(g, chess.Board(START_FEN), LADDER_STAGES[g['ladder_stage'] - 1])
        return jsonify(snapshot(g))


# ---------- Rent Mode endpoints ----------

def rent_guard(g):
    """Return an error response unless the player is in Rent Mode."""
    if g['mode'] != 'rent':
        return jsonify({'error': 'Only available in Rent Mode'}), 400
    return None


@app.route('/next_rent_stage', methods=['POST'])
def next_rent_stage():
    """Advance to the next Rent Mode stage."""
    g = get_game()
    with g['lock']:
        err = rent_guard(g)
        if err:
            return err
        if g['rent_stage'] >= len(RENT_STAGES):
            return jsonify({'error': 'Already on the final stage'}), 400

        start_rent_stage(g, g['rent_stage'] + 1)
        return jsonify(snapshot(g))


@app.route('/retry_rent_stage', methods=['POST'])
def retry_rent_stage():
    """Restart the current Rent Mode stage (or the custom setup being played)."""
    g = get_game()
    with g['lock']:
        err = rent_guard(g)
        if err:
            return err

        if g['custom_start']:
            start_custom_position(g, *g['custom_start'])
        else:
            start_rent_stage(g, g['rent_stage'])
        return jsonify(snapshot(g))


@app.route('/reset', methods=['POST'])
def reset():
    """Restart the current mode from scratch."""
    g = get_game()
    with g['lock']:
        apply_mode(g, g['mode'])
        return jsonify(snapshot(g))


if __name__ == '__main__':
    # Local testing only. On the public site, gunicorn runs the app instead.
    app.run(debug=True, port=5000)