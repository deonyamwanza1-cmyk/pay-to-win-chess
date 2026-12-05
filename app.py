from flask import Flask, render_template, request, jsonify, session
import chess
import chess.engine
import os
import time
import uuid
import threading

app = Flask(__name__)

# Used to sign the cookie that tells the server which player is which.
# On your host, set a SECRET_KEY environment variable to a long random string.
app.secret_key = os.environ.get("SECRET_KEY", "dev-only-change-me")
app.config.update(SESSION_COOKIE_HTTPONLY=True, SESSION_COOKIE_SAMESITE="Lax")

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

# Game modes. 'income' is paid to the player after every move they make,
# on top of the move-quality reward.
MODES = {
    # max_buys_per_turn: None = unlimited. Set to None on 'broke' to turn the cap off.
    # reward_scale: multiplier on the move-quality reward (1.0 = normal).
    'classic': {'label': 'Classic', 'money': START_MONEY, 'income': 0,
                'reward_scale': 1.0, 'max_buys_per_turn': None},
    'broke':   {'label': 'Broke Mode', 'money': 0, 'income': 6_000,
                'reward_scale': 0.5, 'max_buys_per_turn': 1},
}

# ---------- Per-player game state ----------
# Every visitor gets their own game, found through a cookie.
games = {}
games_lock = threading.Lock()
GAME_TTL_SECONDS = 2 * 60 * 60   # forget games idle for 2 hours

# Never run more than 2 Stockfish processes at once, so a burst of
# players can't freeze a small server. Others wait their turn.
engine_slots = threading.Semaphore(2)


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
    g['last_seen'] = time.time()
    g['lock'] = threading.Lock()
    return g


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


def moves_survived(board):
    """How many moves the player has made in the current line.
    Derived from the board, so undo/revive keep it correct automatically."""
    return board.fullmove_number - 1 + (1 if board.turn == chess.BLACK else 0)


def apply_mode(g, mode):
    """Reset the game to the starting position of the given mode."""
    cfg = MODES[mode]
    g['mode'] = mode
    g['income'] = cfg['income']
    set_state(g, chess.Board(START_FEN), cfg['money'])


def snapshot(g):
    return {
        'fen': g['board'].fen(),
        'money': g['money'],
        'move_history': g['history'],
        'mode': g['mode'],
        'income': g['income'],
        'moves_survived': moves_survived(g['board']),
    }


def rewind_to_white_turn(g):
    """Pop at least one history entry, then keep popping until the latest
    entry is a position with White to move. Returns that board."""
    history = g['history']
    history.pop()
    while len(history) > 1 and chess.Board(history[-1]).turn == chess.BLACK:
        history.pop()
    return chess.Board(history[-1])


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
        data = snapshot(g)
        data.update({
            'piece_costs': PIECE_COSTS,
            'takeback_cost': TAKEBACK_COST,
            'revive_cost': REVIVE_COST,
        })
        return jsonify(data)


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

        board_before = board.copy()

        with engine_slots:
            # Open ONE engine: evaluate player's move quality, then let it reply
            try:
                engine = chess.engine.SimpleEngine.popen_uci(STOCKFISH_PATH)
            except Exception as e:
                return jsonify({'error': 'Engine failed to start: ' + str(e)}), 500

            try:
                try:
                    engine.configure({"Threads": 1, "Hash": 16})
                except Exception:
                    pass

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

                # --- Bot's reply (same engine) ---
                try:
                    result = engine.play(board, chess.engine.Limit(time=0.1))
                    bot_move = result.move
                    board.push(bot_move)
                    g['history'].append(board.fen())
                    bot_from = chess.square_name(bot_move.from_square)
                    bot_to = chess.square_name(bot_move.to_square)
                except Exception as e:
                    # Roll back the player's move so state stays consistent
                    board.pop()
                    g['history'].pop()
                    g['money'] -= reward + income
                    return jsonify({'error': 'Bot failed to move: ' + str(e)}), 500

                response.update({
                    'fen': board.fen(),  # position AFTER the bot's reply
                    'bot_move_from': bot_from,
                    'bot_move_to': bot_to,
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
                try:
                    engine.quit()
                except Exception:
                    pass


@app.route('/buy_piece', methods=['POST'])
def buy_piece():
    g = get_game()
    data = request.get_json(silent=True) or {}
    piece_type = str(data.get('piece_type', 'q')).lower()
    square_name = data.get('square')

    with g['lock']:
        board = g['board']

        if piece_type not in PIECE_COSTS:
            return jsonify({'error': 'Invalid piece type'}), 400

        limit = MODES[g['mode']].get('max_buys_per_turn')
        if limit is not None and g['buys_this_turn'] >= limit:
            return jsonify({'error': f'Only {limit} purchase per turn - make a move first'}), 400

        cost = PIECE_COSTS[piece_type]
        if g['money'] < cost:
            return jsonify({'error': 'Insufficient funds'}), 400

        if piece_type == 'p':
            try:
                pawn_rank = chess.square_rank(chess.parse_square(square_name))
            except (ValueError, TypeError):
                pawn_rank = None
            if pawn_rank is not None and pawn_rank not in PAWN_BUY_RANKS:
                return jsonify({'error': 'Pawns can only be bought on ranks 2-3'}), 400

        if not is_valid_drop(board, piece_type, square_name):
            return jsonify({'error': 'Invalid placement'}), 400

        square = chess.parse_square(square_name)
        piece = chess.Piece.from_symbol(piece_type.upper())
        board.set_piece_at(square, piece)
        board.ep_square = None
        g['money'] -= cost
        g['buys_this_turn'] += 1

        g['history'].append(board.fen())

        return jsonify({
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
        if g['money'] < TAKEBACK_COST:
            return jsonify({'error': 'Insufficient funds'}), 400

        if len(g['history']) < 2:
            return jsonify({'error': 'Cannot undo'}), 400

        g['board'] = rewind_to_white_turn(g)
        g['money'] -= TAKEBACK_COST
        g['buys_this_turn'] = 0

        return jsonify({
            'fen': g['board'].fen(),
            'money': g['money'],
            'cost': TAKEBACK_COST,
            'moves_survived': moves_survived(g['board']),
            'move_history': g['history'],
        })


@app.route('/revive', methods=['POST'])
def revive():
    g = get_game()
    with g['lock']:
        if g['money'] < REVIVE_COST:
            return jsonify({'error': 'Insufficient funds'}), 400

        if len(g['history']) < 3 or not g['board'].is_checkmate():
            return jsonify({'error': 'Cannot revive'}), 400

        # Undo bot's checkmating move and player's preceding move
        g['board'] = rewind_to_white_turn(g)
        g['money'] -= REVIVE_COST
        g['buys_this_turn'] = 0

        return jsonify({
            'fen': g['board'].fen(),
            'money': g['money'],
            'cost': REVIVE_COST,
            'moves_survived': moves_survived(g['board']),
            'move_history': g['history'],
        })


@app.route('/start_custom', methods=['POST'])
def start_custom():
    """Replace the current game with one that starts from a user-built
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
        set_state(g, new_board, money)
        return jsonify({
            'moves_survived': 0,
            'fen': g['board'].fen(),
            'money': g['money'],
            'move_history': g['history'],
        })


@app.route('/start_mode', methods=['POST'])
def start_mode():
    """Start a fresh game in the chosen mode ('classic' or 'broke')."""
    g = get_game()
    data = request.get_json(silent=True) or {}
    mode = data.get('mode')
    if mode not in MODES:
        return jsonify({'error': 'Unknown mode'}), 400

    with g['lock']:
        apply_mode(g, mode)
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