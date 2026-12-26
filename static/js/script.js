import { Chessground } from 'https://esm.sh/chessground@9.2.1';

// White starts with only a king; every other white piece must be bought.
const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/8/4K3 w kq - 0 1";
let chess = new Chess(START_FEN);
let ground = null;
let fenHistory = [chess.fen()];
let currentDisplayIndex = 0;
let playerMoney = 500000;
let selectedShopPiece = null;
let reviveTimer = null;
let reviveCountdown = 10;

// Game mode state (set by the server)
let gameMode = 'classic';
let gameIncome = 0;
let movesSurvived = 0;

// Custom Board Editor state
let editorActive = false;
let editorTool = 'move'; // 'move' | 'erase' | '<color>-<role>' e.g. 'white-queen'

// Prices depend on the active mode; the server sends the right ones (see applyModeData).
let PIECE_COSTS = { p: 10000, n: 30000, b: 30000, r: 50000, q: 90000 };
let TAKEBACK_COST = 20000;
let REVIVE_COST = 50000;

// Budget Ladder state
let LADDER_STAGES = [10, 100, 1000, 10000];
let FREEZE_COST = 250;
let NUKE_COST = 2500;
let ladderStage = 1;
let ladderBudget = 0;
let freezeActive = false;   // a Freeze token is waiting for the player's next move
let nukeArmed = false;      // next board click drops the Orbital Nuke

// Even More Pay To Win state (Double Move and the nuke reuse the ladder's variables)
let STEAL_COSTS = {};
let BRIBE_COST = 65000;
let TELEPORT_COST = 25000;
let bribeActive = false;    // Stockfish throws its next move
let moneySpent = 0;
let armedPower = null;      // 'steal' | 'teleport' while picking squares on the board
let teleportFrom = null;    // piece picked up by Teleport

const hasPowers = () => gameMode === 'ladder' || gameMode === 'premium';

// Rent Mode state
let rentStage = 1;
let rentStages = [];
let botMoney = 0;
let botPaysRent = false;
let currentRent = 50000;
let movesUntilRent = 5;
let rentFxTimers = [];      // pending pauses, banners and flashes
let rentBusy = false;       // true while a turn is being played back
let movePending = false;    // true while waiting for the server to answer a move

const fmt = n => n.toLocaleString('en-US');

// Copy mode-specific prices and ladder info from any server response.
function applyModeData(data) {
    if (data.piece_costs) PIECE_COSTS = data.piece_costs;
    if (data.takeback_cost !== undefined) TAKEBACK_COST = data.takeback_cost;
    if (data.revive_cost !== undefined) REVIVE_COST = data.revive_cost;
    if (data.freeze_cost !== undefined) FREEZE_COST = data.freeze_cost;
    if (data.nuke_cost !== undefined) NUKE_COST = data.nuke_cost;
    if (data.ladder_stages) LADDER_STAGES = data.ladder_stages;
    if (data.ladder_stage !== undefined) ladderStage = data.ladder_stage;
    if (data.ladder_budget !== undefined) ladderBudget = data.ladder_budget;
    if (data.freeze_active !== undefined) freezeActive = data.freeze_active;
    if (data.steal_costs) STEAL_COSTS = data.steal_costs;
    if (data.bribe_cost !== undefined) BRIBE_COST = data.bribe_cost;
    if (data.teleport_cost !== undefined) TELEPORT_COST = data.teleport_cost;
    if (data.bribe_active !== undefined) bribeActive = data.bribe_active;
    if (data.spent !== undefined) moneySpent = data.spent;
    if (data.rent_stage !== undefined) rentStage = data.rent_stage;
    if (data.rent_stages) rentStages = data.rent_stages;
    if (data.bot_money !== undefined) botMoney = data.bot_money;
    if (data.bot_pays_rent !== undefined) botPaysRent = data.bot_pays_rent;
    if (data.current_rent !== undefined) currentRent = data.current_rent;
    if (data.moves_until_rent !== undefined) movesUntilRent = data.moves_until_rent;
}

// Refresh prices, ability buttons and layout to match the active mode.
function updateModeUI() {
    const ladder = gameMode === 'ladder';
    const premium = gameMode === 'premium';
    const powers = hasPowers();

    document.querySelectorAll('.shop-item').forEach(el => {
        const cost = PIECE_COSTS[el.dataset.piece];
        const label = el.querySelector('.piece-cost');
        if (label && cost !== undefined) label.innerText = '$' + fmt(cost);
        // Affordable items glow, unaffordable ones dim (styled in ladder mode only)
        const canAfford = cost !== undefined && playerMoney >= cost;
        el.classList.toggle('affordable', canAfford);
        el.classList.toggle('unaffordable', !canAfford);
    });

    const undoBtn = document.getElementById('undo-btn');
    if (undoBtn) {
        undoBtn.innerText = powers ? `↩ Undo ($${fmt(TAKEBACK_COST)})` : `Undo Move ($${fmt(TAKEBACK_COST)})`;
        undoBtn.classList.toggle('unaffordable', playerMoney < TAKEBACK_COST);
        // Undo sits in the Abilities row when there is one; otherwise in its normal slot
        const slot = powers
            ? document.querySelector('#abilities-section .ability-row')
            : document.getElementById('undo-home');
        if (slot && undoBtn.parentElement !== slot) slot.appendChild(undoBtn);
    }
    const reviveBtn = document.getElementById('revive-btn');
    if (reviveBtn && !reviveBtn.disabled) reviveBtn.innerText = `Revive King ($${fmt(REVIVE_COST)})`;

    const abilities = document.getElementById('abilities-section');
    if (abilities) abilities.classList.toggle('hidden', !powers);
    const sidebar = document.getElementById('game-sidebar');
    if (sidebar) {
        sidebar.classList.toggle('ladder', powers);   // compact layout that fits the abilities
        sidebar.classList.toggle('premium', premium);
    }

    renderLadderSteps();
    updateRentUI();
    const skipBtn = document.getElementById('skip-stage-btn');
    if (skipBtn) {
        const canSkip = !editorActive && ((ladder && ladderStage < LADDER_STAGES.length) ||
                        (gameMode === 'rent' && rentStage < rentStages.length));
        skipBtn.classList.toggle('hidden', !canSkip);
        skipBtn.title = 'Jump to the next stage (recording helper)';
    }

    const setText = (id, text) => {
        const e = document.getElementById(id);
        if (e) e.innerText = text;
    };
    const freezeBtn = document.getElementById('freeze-btn');
    if (freezeBtn) {
        setText('freeze-name', premium ? (freezeActive ? 'Move Twice!' : 'Double Move')
            : (freezeActive ? 'Freeze Active!' : 'Freeze Turn'));
        setText('freeze-icon', premium ? '⏩' : '❄️');
        setText('freeze-price', '$' + fmt(FREEZE_COST));
        freezeBtn.classList.toggle('armed', freezeActive);
        freezeBtn.classList.toggle('unaffordable', !freezeActive && playerMoney < FREEZE_COST);
    }
    const nukeBtn = document.getElementById('nuke-btn');
    if (nukeBtn) {
        setText('nuke-name', nukeArmed ? 'Pick a square' : 'Orbital Nuke');
        setText('nuke-price', '$' + fmt(NUKE_COST));
        nukeBtn.classList.toggle('armed', nukeArmed);
        nukeBtn.classList.toggle('unaffordable', !nukeArmed && playerMoney < NUKE_COST);
    }

    setText('abilities-title', premium ? 'Powers' : 'Abilities');
    if (!premium) return;
    const power = (id, name, price, armed, cost) => {
        const btn = document.getElementById(id + '-btn');
        setText(id + '-name', name);
        setText(id + '-price', price);
        btn.classList.toggle('armed', armed);
        btn.classList.toggle('unaffordable', !armed && playerMoney < cost);
    };
    const cheapest = Math.min(...Object.values(STEAL_COSTS));
    power('steal', armedPower === 'steal' ? 'Pick a piece' : 'Buy Their Piece',
        'from $' + fmt(cheapest), armedPower === 'steal', cheapest);
    power('bribe', bribeActive ? 'Bribe Paid!' : 'Bribe Stockfish', '$' + fmt(BRIBE_COST), bribeActive, BRIBE_COST);
    power('teleport', armedPower === 'teleport' ? (teleportFrom ? 'Pick a square' : 'Pick a piece') : 'Teleport',
        '$' + fmt(TELEPORT_COST), armedPower === 'teleport', TELEPORT_COST);
}

// 4-pill ladder: completed stages get a check, the current one is highlighted, later ones dim.
function renderLadderSteps() {
    const wrap = document.getElementById('ladder-steps');
    if (!wrap) return;
    const ladder = gameMode === 'ladder';
    wrap.classList.toggle('hidden', !ladder);
    if (!ladder) return;

    wrap.innerHTML = '';
    LADDER_STAGES.forEach((budget, i) => {
        const n = i + 1;
        if (i > 0) {
            const arrow = document.createElement('span');
            arrow.className = 'ladder-arrow';
            arrow.textContent = '→';
            wrap.appendChild(arrow);
        }
        const pill = document.createElement('span');
        pill.className = 'ladder-step ' + (n < ladderStage ? 'done' : n === ladderStage ? 'active' : 'future');
        pill.textContent = (n < ladderStage ? '✓ ' : '') + '$' + fmt(budget);
        wrap.appendChild(pill);
    });
}

// ---------- Rent Mode UI ----------

// Show/hide everything that differs in Rent Mode and refresh the rent numbers.
function updateRentUI() {
    const rent = gameMode === 'rent';
    const toggle = (selector, hidden) => {
        const el = document.querySelector(selector);
        if (el) el.classList.toggle('hidden', hidden);
    };

    toggle('.shop-panel', rent);
    toggle('#undo-home', rent);
    toggle('#open-editor-btn', editorActive);
    toggle('#rent-card', !rent);
    toggle('#rent-steps', !rent);
    toggle('#bot-balance', !(rent && botPaysRent));
    document.getElementById('game-sidebar').classList.toggle('rent', rent);
    if (!rent) return;

    document.getElementById('bot-balance').innerText = `💰 Bot Balance: $${fmt(botMoney)}`;
    document.getElementById('rent-title').innerText = botPaysRent ? 'STOCKFISH RENT DUE' : 'YOUR RENT DUE';
    document.getElementById('rent-amount').innerText = '$' + fmt(currentRent);
    document.getElementById('rent-countdown').innerText =
        movesUntilRent === 0 ? 'DUE NOW'
            : `in ${movesUntilRent} move${movesUntilRent === 1 ? '' : 's'}`;

    const card = document.getElementById('rent-card');
    card.classList.toggle('landlord', botPaysRent);
    card.classList.toggle('urgent', movesUntilRent <= 1);

    renderRentSteps();
}

function rentStageName(n) {
    const cfg = rentStages[n - 1];
    if (!cfg) return '';
    if (cfg.bot_pays_rent) return 'Landlord';
    return '$' + fmt(cfg.player_money / 1000) + 'k';
}

function renderRentSteps() {
    const wrap = document.getElementById('rent-steps');
    wrap.innerHTML = '';
    rentStages.forEach((cfg, i) => {
        const n = i + 1;
        if (i > 0) {
            const arrow = document.createElement('span');
            arrow.className = 'ladder-arrow';
            arrow.textContent = '→';
            wrap.appendChild(arrow);
        }
        const pill = document.createElement('span');
        pill.className = 'ladder-step ' + (n < rentStage ? 'done' : n === rentStage ? 'active' : 'future');
        pill.textContent = `Stage ${n}: ${rentStageName(n)}`;
        wrap.appendChild(pill);
    });
}

function laterRentFx(delay, effect) {
    rentFxTimers.push(setTimeout(effect, delay));
}

// Drop any pending or visible effects from the previous stage
function clearRentFx() {
    rentFxTimers.forEach(clearTimeout);
    rentFxTimers = [];
    rentBusy = false;
    document.querySelectorAll('.repo-banner, .repo-flash').forEach(el => el.remove());
}

const PIECE_NAMES = { q: 'QUEEN', r: 'ROOK', b: 'BISHOP', n: 'KNIGHT', p: 'PAWN' };

// Pauses between Rent Mode events, in milliseconds. Raise them to slow things down.
const RENT_PACE = {
    beforeBot: 1500,       // your move -> Stockfish's move
    earnings: 600,         // a move -> its capture / check money
    beforeRentDue: 1800,   // a move -> "RENT IS DUE!"
    beforeCollect: 2500,   // "RENT IS DUE!" -> paid, or "NOT ENOUGH MONEY!"
    beforeRepo: 2500,      // "NOT ENOUGH MONEY!" -> repo
    afterRent: 3200,       // paid / repo -> whatever happens next
    beforeGameOver: 1500,  // last event -> game over screen
};

const rentWait = ms => new Promise(resolve => laterRentFx(ms, resolve));

// Show a position in the middle of a turn (board locked, history untouched)
function showRentPosition(fen, lastMove) {
    const side = fen.split(' ')[1];
    ground.set({
        fen: fen,
        turnColor: side === 'w' ? 'white' : 'black',
        lastMove: lastMove,
        check: new Chess(fen).in_check(),
        movable: { color: 'none', dests: new Map() },
    });
}

// Capture / check money for whoever just moved
async function showRentEarnings(data) {
    if (!data.player_earned && !data.bot_earned) return;
    const bot = data.bot_pays_rent;
    const who = bot ? 'Stockfish ' : '';

    await rentWait(RENT_PACE.earnings);
    if (bot) botMoney += data.bot_earned;
    else playerMoney += data.player_earned;
    updateMoneyDisplay();

    if (data.capture_earned) {
        showFloatingText(`${who}+$${fmt(data.capture_earned)} Capture!`, bot ? '#ff8a80' : '#4caf50');
    }
    if (data.check_earned) {
        if (data.capture_earned) await rentWait(800);
        showFloatingText(`${who}+$${fmt(data.check_earned)} Check!`, bot ? '#ff8a80' : '#4fc3f7', '38%');
    }
}

// "RENT IS DUE!" -> paid, or "NOT ENOUGH MONEY!" -> repo
async function playRentDay(data) {
    const bot = data.bot_pays_rent;

    await rentWait(RENT_PACE.beforeRentDue);
    showRentBanner(bot ? 'STOCKFISH RENT IS DUE!' : 'RENT IS DUE!', `$${fmt(data.rent_due)}`,
        'due', RENT_PACE.beforeCollect);
    await rentWait(RENT_PACE.beforeCollect);

    const short = data.rent_paid < data.rent_due;
    if (short) {
        showRentBanner('NOT ENOUGH MONEY!',
            `${bot ? 'Stockfish has' : 'You have'} $${fmt(data.rent_paid)} of $${fmt(data.rent_due)}`,
            'broke', RENT_PACE.beforeRepo);
        await rentWait(RENT_PACE.beforeRepo);
    }

    // The money changes hands
    if (bot) {
        botMoney -= data.rent_paid;
        playerMoney += data.rent_paid;
    } else {
        playerMoney -= data.rent_paid;
    }
    currentRent = data.current_rent;
    movesUntilRent = data.moves_until_rent;
    updateMoneyDisplay();

    if (!short) {
        showFloatingText(bot ? `+$${fmt(data.rent_paid)} RENT COLLECTED!` : `-$${fmt(data.rent_paid)} RENT PAID!`,
            bot ? '#ffd54f' : '#ff9800');
    } else {
        const repo = data.repo_pieces;
        const counts = {};
        repo.forEach(p => { counts[p.piece] = (counts[p.piece] || 0) + 1; });
        const list = Object.entries(counts)
            .map(([piece, n]) => PIECE_NAMES[piece] + (n > 1 ? ` ×${n}` : ''))
            .join(', ');
        showRentPosition(data.after_repo);
        repo.forEach(p => flashSquare(p.square));
        showRentBanner(bot ? 'STOCKFISH EVICTED!' : 'EVICTION!',
            list ? `REPO'D: ${list}!` : 'NOTHING LEFT TO REPO!', 'broke', RENT_PACE.afterRent);
    }
    await rentWait(RENT_PACE.afterRent);
}

// Play one full Rent Mode turn back, one event at a time
async function playRentTurn(data) {
    clearRentFx();
    rentBusy = true;
    ground.cancelMove();
    clearShopSelection();

    const bot = data.bot_pays_rent;
    showRentPosition(data.after_player);
    movesSurvived = data.moves_survived;
    updateStatsDisplay();
    if (data.rent_triggered && !bot) {
        movesUntilRent = 0;
        updateModeUI();
    }

    const botMoves = async () => {
        if (!data.after_bot) return;
        await rentWait(RENT_PACE.beforeBot);
        showRentPosition(data.after_bot, [data.bot_move_from, data.bot_move_to]);
    };

    if (bot) {
        // Stage 3: Stockfish moves first, then owes rent
        await botMoves();
        if (data.rent_triggered) {
            movesUntilRent = 0;
            updateModeUI();
        }
        await showRentEarnings(data);
        if (data.rent_triggered) await playRentDay(data);
    } else {
        // Stages 1-2: your rent is settled before Stockfish replies
        await showRentEarnings(data);
        if (data.rent_triggered) await playRentDay(data);
        await botMoves();
    }

    // Sync with the server and hand the board back
    applyModeData(data);
    playerMoney = data.money;
    movesSurvived = data.moves_survived;
    chess.load(data.fen);
    fenHistory = data.move_history.slice();
    currentDisplayIndex = fenHistory.length - 1;
    updateMoneyDisplay();
    ground.set({ check: false });
    rentBusy = false;
    updateBoardState();

    if (data.game_over) {
        await rentWait(RENT_PACE.beforeGameOver);
        triggerGameOverModal();
    }
}

function showRentBanner(headline, detail, kind, duration) {
    document.querySelectorAll('.repo-banner').forEach(el => el.remove());
    const container = document.getElementById('floating-text-container');
    const el = document.createElement('div');
    el.className = 'repo-banner ' + kind;
    el.style.animationDuration = duration + 'ms';
    [headline, detail].forEach(line => {
        const span = document.createElement('span');
        span.textContent = line;
        el.appendChild(span);
    });
    container.appendChild(el);
    laterRentFx(duration, () => el.remove());
}

// Red flash on a square that just lost a piece (white orientation)
function flashSquare(square) {
    const container = document.getElementById('floating-text-container');
    const el = document.createElement('div');
    el.className = 'repo-flash';
    el.style.left = ('abcdefgh'.indexOf(square[0]) * 12.5) + '%';
    el.style.top = ((8 - parseInt(square[1], 10)) * 12.5) + '%';
    container.appendChild(el);
    laterRentFx(2400, () => el.remove());
}

// ---------- helpers ----------

function getLegalDestinations(gameInstance) {
    const dests = new Map();
    chess.SQUARES.forEach(square => {
        const moves = gameInstance.moves({ square: square, verbose: true });
        if (moves.length > 0) {
            dests.set(square, moves.map(m => m.to));
        }
    });
    return dests;
}

function updateStatsDisplay() {
    const label = document.getElementById('mode-label');
    const moves = document.getElementById('moves-count');
    if (label) {
        if (gameMode === 'broke') {
            label.innerText = `💸 Broke Mode (+$${fmt(gameIncome)}/move)`;
        } else if (gameMode === 'ladder') {
            label.innerText = `🏆 Stage ${ladderStage}/${LADDER_STAGES.length} ($${fmt(ladderBudget)})`;
        } else if (gameMode === 'rent') {
            label.innerText = `🏠 Rent Mode ${rentStage}/${rentStages.length}`;
        } else if (gameMode === 'premium') {
            label.innerText = '💎 Even More P2W';
        } else {
            label.innerText = 'Classic Mode';
        }
    }
    if (moves) moves.innerText = `Moves: ${movesSurvived}`;
}

function updateMoneyDisplay() {
    document.getElementById('money-amount').innerText = '$' + fmt(playerMoney);
    updateStatsDisplay();
    updateModeUI();
}

function showFloatingText(text, color, top) {
    const container = document.getElementById('floating-text-container');
    if (!container) return;
    const el = document.createElement('div');
    el.className = 'floating-text';
    el.innerText = text;
    el.style.color = color || '#4caf50';
    el.style.left = '50%';
    el.style.top = top || '50%';
    container.appendChild(el);
    setTimeout(() => el.remove(), 2000);
}

function isViewingHistory() {
    return currentDisplayIndex !== fenHistory.length - 1;
}

// Convert a click event on the board to an algebraic square
function eventToSquare(evt) {
    const boardEl = document.getElementById('myBoard');
    const rect = boardEl.getBoundingClientRect();
    const file = Math.floor((evt.clientX - rect.left) / (rect.width / 8));
    const rank = Math.floor((evt.clientY - rect.top) / (rect.height / 8));
    if (file < 0 || file > 7 || rank < 0 || rank > 7) return null;
    const files = 'abcdefgh';
    // White orientation: rank 8 at top
    return files[file] + (8 - rank);
}

// ---------- core move flow ----------

function onMove(orig, dest) {
    if (editorActive) return; // free moves in the editor are not game moves
    if (rentBusy) return;
    if (isViewingHistory()) return;
    if (selectedShopPiece || armedPower) return; // shop mode disables normal moves

    const moveObj = chess.move({ from: orig, to: dest, promotion: 'q' });
    if (moveObj === null) {
        updateBoardState();
        return;
    }

    movePending = true;
    fetch('/make_move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: orig, to: dest, promotion: 'q' })
    })
    .then(r => r.json())   // rejected moves come back as { error: reason }
    .then(data => {
        if (data.error) {
            chess.undo();
            showFloatingText(data.error, '#f44336');
            updateBoardState();
            return;
        }

        if (data.rent_stage !== undefined) {   // only Rent Mode move responses have this
            playRentTurn(data);
            return;
        }

        if (data.reward !== undefined) {
            const qualityColors = {
                brilliant: '#ff9800', excellent: '#4caf50', good: '#8bc34a',
                inaccuracy: '#ffc107', mistake: '#ff9800', blunder: '#f44336'
            };
            const color = qualityColors[data.quality] || '#4caf50';
            const label = data.quality.charAt(0).toUpperCase() + data.quality.slice(1);
            // Ladder mode has no move rewards, so just show the move quality
            showFloatingText(gameMode === 'ladder' && !data.reward ? label : `+$${fmt(data.reward)} (${label})`, color);
            if (data.income) {
                setTimeout(() => showFloatingText(`+$${fmt(data.income)} income`, '#ffd54f', '38%'), 350);
            }
        }

        if (data.moves_survived !== undefined) movesSurvived = data.moves_survived;


        if (data.freeze_active !== undefined) freezeActive = data.freeze_active;
        if (data.frozen) {
            setTimeout(() => showFloatingText(gameMode === 'premium' ? 'Bonus move! Go again!' : 'Stockfish skipped its turn!', '#4fc3f7', '38%'), 350);
        }
        if (data.bribe_active !== undefined) bribeActive = data.bribe_active;
        if (data.bribed) {
            setTimeout(() => showFloatingText('Stockfish took the bribe!', '#81c784', '30%'), 700);
        }

        if (data.money !== undefined) {
            playerMoney = data.money;
            updateMoneyDisplay();
        }

        // Authoritative resync
        chess.load(data.fen);
        if (data.move_history) {
            fenHistory = data.move_history.slice();
        } else {
            fenHistory.push(chess.fen());
        }
        currentDisplayIndex = fenHistory.length - 1;

        clearShopSelection();
        updateBoardState();

        if (data.game_over) {
            triggerGameOverModal();
        }
    })
    .catch(err => {
        console.error('Move failed:', err);
        chess.undo();
        showFloatingText('Bot error!', '#f44336');
        updateBoardState();
    })
    .finally(() => { movePending = false; });
}

function attemptDrop(square) {
    if (!selectedShopPiece) return;

    fetch('/buy_piece', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ piece_type: selectedShopPiece, square: square })
    })
    .then(r => r.json())
    .then(data => {
        if (data.error) {
            showFloatingText(data.error, '#f44336');
            updateBoardState();
            return;
        }
        applyModeData(data);
        playerMoney = data.money;
        updateMoneyDisplay();
        showFloatingText(`-$${fmt(data.cost)}`, '#ff9800');
        chess.load(data.fen);
        if (data.move_history) {
            fenHistory = data.move_history.slice();
        } else {
            fenHistory.push(chess.fen());
        }
        currentDisplayIndex = fenHistory.length - 1;
        clearShopSelection();
        updateBoardState();
    })
    .catch(err => {
        console.error('Buy failed:', err);
        showFloatingText('Purchase error!', '#f44336');
        updateBoardState();
    });
}

function clearShopSelection() {
    selectedShopPiece = null;
    nukeArmed = false;   // also cancels nuke targeting
    hideNukeReticle();
    disarmPower();
    document.querySelectorAll('.shop-item').forEach(el => el.classList.remove('selected'));
    const hint = document.getElementById('shop-hint');
    if (hint) hint.innerText = 'Buy your army! Select a piece, then click an empty square';
    updateModeUI();
}

// ---------- board rendering ----------

function updateBoardState() {
    if (editorActive) return; // the editor owns the board while it's open
    if (rentBusy) return;     // so does a Rent Mode turn being played back
    const viewing = isViewingHistory();
    const turnColor = chess.turn() === 'w' ? 'white' : 'black';
    const shopping = (!!selectedShopPiece || nukeArmed || !!armedPower) && !viewing;

    let movableColor;
    let dests;

    if (viewing || shopping) {
        movableColor = 'none';
        dests = new Map();
    } else {
        movableColor = chess.turn() === 'w' ? 'white' : 'black';
        dests = getLegalDestinations(chess);
    }

    ground.set({
        fen: fenHistory[currentDisplayIndex],
        turnColor: turnColor,
        movable: {
            color: movableColor,
            dests: dests,
            free: false,           // never use chessground free mode
            showDests: true,
        }
    });
}

// ---------- init ----------

document.addEventListener('DOMContentLoaded', () => {
    const boardContainer = document.getElementById('myBoard');

    ground = Chessground(boardContainer, {
        fen: chess.fen(),
        orientation: 'white',
        movable: {
            free: false,
            color: 'white',
            dests: getLegalDestinations(chess),
            events: { after: onMove }
        },
        drawable: { enabled: true },
    });

    // Shop placement: capture clicks on the board directly when shopping
    boardContainer.addEventListener('click', (evt) => {
        if (editorActive) { handleEditorClick(evt); return; }
        if (nukeArmed) {
            if (isViewingHistory()) return;
            const target = eventToSquare(evt);
            if (target) attemptNuke(target);
            return;
        }
        if (armedPower) {
            if (isViewingHistory()) return;
            const target = eventToSquare(evt);
            if (target) handlePowerClick(target);
            return;
        }
        if (!selectedShopPiece) return;
        if (isViewingHistory()) return;
        // Ignore clicks on chessground pieces (those start drags); we only care about empty squares
        const square = eventToSquare(evt);
        if (!square) return;
        // Only allow drops on empty squares
        if (chess.get(square)) return;
        attemptDrop(square);
    });

    // Nuke targeting: preview the 3x3 blast radius under the cursor
    boardContainer.addEventListener('mousemove', (evt) => {
        if (!nukeArmed || editorActive || isViewingHistory()) { hideNukeReticle(); return; }
        const square = eventToSquare(evt);
        if (square) showNukeReticle(square); else hideNukeReticle();
    });
    boardContainer.addEventListener('mouseleave', hideNukeReticle);

    // Shop item selection
    document.querySelectorAll('.shop-item').forEach(el => {
        el.addEventListener('click', () => {
            const piece = el.dataset.piece;
            if (playerMoney < PIECE_COSTS[piece]) {
                showFloatingText('Not enough money!', '#f44336');
                return;
            }
            if (selectedShopPiece === piece) {
                clearShopSelection();
            } else {
                document.querySelectorAll('.shop-item').forEach(e => e.classList.remove('selected'));
                el.classList.add('selected');
                selectedShopPiece = piece;
                nukeArmed = false;
                disarmPower();
                updateModeUI();
                document.getElementById('shop-hint').innerText =
                    `Click an empty square to place your ${piece.toUpperCase()} ($${fmt(PIECE_COSTS[piece])}).`;
            }
            updateBoardState();
        });
    });

    // Undo button
    document.getElementById('undo-btn').addEventListener('click', () => {
        if (playerMoney < TAKEBACK_COST) {
            showFloatingText('Not enough money!', '#f44336');
            return;
        }
        fetch('/undo_move', { method: 'POST' })
        .then(r => {
            if (!r.ok) throw new Error('Server error ' + r.status);
            return r.json();
        })
        .then(data => {
            if (data.error) {
                showFloatingText(data.error, '#f44336');
                return;
            }
            if (data.moves_survived !== undefined) movesSurvived = data.moves_survived;
            applyModeData(data);
            playerMoney = data.money;
            updateMoneyDisplay();
            showFloatingText(`-$${fmt(data.cost)}`, '#ff9800');
            chess.load(data.fen);
            fenHistory = data.move_history.slice();
            currentDisplayIndex = fenHistory.length - 1;
            clearShopSelection();
            updateBoardState();
        })
        .catch(err => {
            console.error('Undo failed:', err);
            showFloatingText('Undo error!', '#f44336');
        });
    });

    // Revive button
    document.getElementById('revive-btn').addEventListener('click', () => {
        if (playerMoney < REVIVE_COST) {
            showFloatingText('Not enough money!', '#f44336');
            return;
        }
        fetch('/revive', { method: 'POST' })
        .then(r => {
            if (!r.ok) throw new Error('Server error ' + r.status);
            return r.json();
        })
        .then(data => {
            if (data.error) {
                showFloatingText(data.error, '#f44336');
                return;
            }
            if (data.moves_survived !== undefined) movesSurvived = data.moves_survived;
            applyModeData(data);
            playerMoney = data.money;
            updateMoneyDisplay();
            chess.load(data.fen);
            fenHistory = data.move_history.slice();
            currentDisplayIndex = fenHistory.length - 1;
            closeGameOverModal();
            clearShopSelection();
            updateBoardState();
            showFloatingText('King Revived!', '#4caf50');
        })
        .catch(err => {
            console.error('Revive failed:', err);
            showFloatingText('Revive error!', '#f44336');
        });
    });

    // Budget Ladder abilities and stage buttons
    document.getElementById('freeze-btn').addEventListener('click', useFreeze);
    document.getElementById('nuke-btn').addEventListener('click', toggleNuke);
    document.getElementById('bribe-btn').addEventListener('click', useBribe);
    document.getElementById('steal-btn').addEventListener('click', () => togglePower('steal'));
    document.getElementById('teleport-btn').addEventListener('click', () => togglePower('teleport'));
    // The stage buttons are shared by Budget Ladder and Rent Mode
    const stageUrl = action => `/${action}_${gameMode === 'rent' ? 'rent' : 'ladder'}_stage`;
    document.getElementById('ladder-retry-btn').addEventListener('click', () => goLadderStage(stageUrl('retry')));
    document.getElementById('ladder-next-btn').addEventListener('click', () => goLadderStage(stageUrl('next')));
    document.getElementById('skip-stage-btn').addEventListener('click', () => goLadderStage(stageUrl('next')));
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && (nukeArmed || armedPower)) {
            clearShopSelection();
            updateBoardState();
        }
    });

    document.getElementById('close-modal').addEventListener('click', closeGameOverModal);

    // Mode menu
    document.querySelectorAll('.menu-card').forEach(card => {
        card.addEventListener('click', () => startMode(card.dataset.mode));
    });
    document.getElementById('menu-btn').addEventListener('click', () => location.reload());

    // Custom Board Editor
    buildPalette();
    document.getElementById('open-editor-btn').addEventListener('click', openEditor);
    document.getElementById('editor-cancel').addEventListener('click', closeEditor);
    document.getElementById('editor-start').addEventListener('click', startCustomGame);
    document.querySelectorAll('.tool-btn').forEach(btn => {
        btn.addEventListener('click', () => selectTool(btn.dataset.tool));
    });
    document.querySelectorAll('[data-preset]').forEach(btn => {
        btn.addEventListener('click', () => {
            ground.set({ fen: EDITOR_PRESETS[btn.dataset.preset] });
            setEditorError('');
        });
    });

    // Initial state sync
    fetch('/get_state')
        .then(r => r.json())
        .then(data => {
            gameMode = data.mode || 'classic';
            gameIncome = data.income || 0;
            applyModeData(data);
            movesSurvived = data.moves_survived || 0;
            playerMoney = data.money;
            updateMoneyDisplay();
            if (data.move_history) {
                fenHistory = data.move_history.slice();
                chess.load(data.fen);
                currentDisplayIndex = fenHistory.length - 1;
                updateBoardState();
            }
        })
        .catch(err => console.error('State load failed:', err));
});

function closeGameOverModal() {
    document.getElementById('game-over-modal').classList.add('hidden');
    if (reviveTimer) {
        clearInterval(reviveTimer);
        reviveTimer = null;
    }
}

const fn = {
    changeMove(step) {
        if (rentBusy) return;
        const newIndex = currentDisplayIndex + step;
        if (newIndex >= 0 && newIndex < fenHistory.length) {
            currentDisplayIndex = newIndex;
            clearShopSelection();
            updateBoardState();
        }
    },
    goToMove(target) {
        if (rentBusy) return;
        currentDisplayIndex = (target === 'end') ? fenHistory.length - 1 : target;
        clearShopSelection();
        updateBoardState();
    }
};

window.changeMove = fn.changeMove;
window.goToMove = fn.goToMove;

function triggerGameOverModal() {
    const modal = document.getElementById('game-over-modal');
    const title = document.getElementById('game-over-title');
    const subtitle = document.getElementById('game-over-subtitle');
    const reviveSection = document.getElementById('revive-section');

    modal.classList.remove('hidden');
    reviveSection.style.display = 'none';

    const playerLost = chess.in_checkmate() && chess.turn() === 'w';
    const playerWon = chess.in_checkmate() && chess.turn() === 'b';
    document.getElementById('ladder-actions').classList.add('hidden');
    document.getElementById('ladder-recap').classList.add('hidden');
    document.getElementById('play-again-btn').classList.remove('hidden');

    if (chess.in_checkmate()) {
        title.innerText = 'Checkmate!';
        if (playerLost) {
            title.style.color = '#ff5252';
            subtitle.innerText = `The bot defeated you. You made ${movesSurvived} move${movesSurvived === 1 ? '' : 's'}.`;
            // Ladder mode: don't show a ticking Revive box the player can't afford
            if (!(gameMode === 'ladder' && playerMoney < REVIVE_COST)) {
                reviveSection.style.display = 'block';
                startReviveCountdown();
            }
        } else {
            title.style.color = '#4caf50';
            subtitle.innerText = 'You defeated the bot!';
        }
    } else {
        title.innerText = 'Game Over';
        title.style.color = '';
        subtitle.innerText = "It's a draw!";
    }

    if (gameMode === 'ladder') showLadderModalExtras(title, subtitle, playerWon);
    if (gameMode === 'rent') showRentModalExtras(title, subtitle, playerWon);
    if (gameMode === 'premium') {
        const recap = document.getElementById('ladder-recap');
        recap.innerText = `💸 Total spent: $${fmt(moneySpent)}`;
        recap.classList.remove('hidden');
        if (playerWon) title.innerText = '💎 PAID TO WIN!';
    }
}

// Rent Mode: Next Stage / Retry buttons, or the Landlord victory screen.
function showRentModalExtras(title, subtitle, playerWon) {
    const retryBtn = document.getElementById('ladder-retry-btn');
    const nextBtn = document.getElementById('ladder-next-btn');
    const hasNext = rentStage < rentStages.length;
    const finalWin = playerWon && !hasNext;

    // No buying your way back in Rent Mode
    document.getElementById('revive-section').style.display = 'none';
    document.getElementById('play-again-btn').classList.toggle('hidden', !finalWin);
    document.getElementById('ladder-actions').classList.remove('hidden');

    if (finalWin) {
        title.innerText = '🏆 LANDLORD VICTORY!';
        title.style.color = '#ffd54f';
        subtitle.innerText = 'Stockfish has been evicted. You own the board!';
    }

    nextBtn.className = 'primary';
    nextBtn.innerText = 'Next Stage →';
    nextBtn.classList.toggle('hidden', !hasNext);
    retryBtn.className = hasNext || finalWin ? 'secondary' : 'primary';
    retryBtn.innerText = `Retry Stage ${rentStage}`;
    retryBtn.classList.remove('hidden');
}

// Budget Ladder: Retry / Next Stage buttons, or the final victory message.
function showLadderModalExtras(title, subtitle, playerWon) {
    const actions = document.getElementById('ladder-actions');
    const retryBtn = document.getElementById('ladder-retry-btn');
    const nextBtn = document.getElementById('ladder-next-btn');
    const playAgainBtn = document.getElementById('play-again-btn');
    const recap = document.getElementById('ladder-recap');
    const lastStage = LADDER_STAGES.length;

    // Recap line: how much of this stage's budget was spent
    const spent = Math.max(0, ladderBudget - playerMoney);
    recap.innerText = `Budget spent: $${fmt(spent)} / $${fmt(ladderBudget)}`;
    recap.classList.remove('hidden');

    // Final victory: celebratory screen, Play Again is the main button
    if (playerWon && ladderStage === lastStage) {
        title.innerText = '🏆 VICTORY!';
        title.style.color = '#ffd54f';
        subtitle.innerText = `Stockfish Defeated! $${fmt(LADDER_STAGES[lastStage - 1])} Ladder Complete!`;
        return;
    }

    // The Menu button already restarts the game, so Play Again would be clutter here
    playAgainBtn.classList.add('hidden');

    const hasNext = ladderStage < lastStage;
    actions.classList.remove('hidden');

    // Next Stage is the hero button; Retry is secondary (or the hero on the last stage)
    nextBtn.className = 'primary';
    retryBtn.className = hasNext ? 'secondary' : 'primary';
    nextBtn.innerText = hasNext ? `Next Stage ($${fmt(LADDER_STAGES[ladderStage])}) →` : 'Next Stage →';
    retryBtn.innerText = `Retry Stage ${ladderStage}`;
    nextBtn.classList.toggle('hidden', !hasNext);
    retryBtn.classList.toggle('hidden', playerWon);   // no retry needed after a win
}

function startReviveCountdown() {
    const reviveSection = document.getElementById('revive-section');
    const countdownEl = document.getElementById('countdown');
    const reviveBtn = document.getElementById('revive-btn');
    reviveCountdown = 10;
    countdownEl.innerText = reviveCountdown;

    if (playerMoney < REVIVE_COST) {
        reviveBtn.disabled = true;
        reviveBtn.innerText = 'Revive (Insufficient Funds)';
    } else {
        reviveBtn.disabled = false;
        reviveBtn.innerText = `Revive King ($${fmt(REVIVE_COST)})`;
    }

    if (reviveTimer) clearInterval(reviveTimer);
    reviveTimer = setInterval(() => {
        reviveCountdown--;
        countdownEl.innerText = reviveCountdown;
        if (reviveCountdown <= 0) {
            clearInterval(reviveTimer);
            reviveTimer = null;
            reviveSection.style.display = 'none';
            document.getElementById('game-over-title').innerText = 'Checkmate!';
            document.getElementById('game-over-subtitle').innerText = 'The bot wins. Time expired.';
        }
    }, 1000);
}

// ---------- custom board editor ----------

const EDITOR_ROLES = [
    ['king', '♚'], ['queen', '♛'], ['rook', '♜'],
    ['bishop', '♝'], ['knight', '♞'], ['pawn', '♟\uFE0E'], // \uFE0E forces text (not emoji) pawn
];

const EDITOR_PRESETS = {
    clear: '8/8/8/8/8/8/8/8',
    standard: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR',
    payToWin: 'rnbqkbnr/pppppppp/8/8/8/8/8/4K3',
};

function buildPalette() {
    ['white', 'black'].forEach(color => {
        const row = document.getElementById(`palette-${color}`);
        EDITOR_ROLES.forEach(([role, glyph]) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `tool-btn piece-${color}`;
            btn.dataset.tool = `${color}-${role}`;
            btn.title = `${color} ${role}`;
            btn.textContent = glyph;
            row.appendChild(btn);
        });
    });
}

function setEditorError(msg) {
    document.getElementById('editor-error').innerText = msg || '';
}

function applyEditorInteraction() {
    const moving = editorTool === 'move';
    ground.set({
        movable: {
            free: true,                       // pieces can go anywhere (or be dragged off to delete)
            color: moving ? 'both' : 'none',  // placing/erasing tools disable dragging
            dests: new Map(),
            showDests: false,
        },
        draggable: { enabled: true, deleteOnDropOff: true },
        selectable: { enabled: moving },
        premovable: { enabled: false },
        autoCastle: false,                    // don't auto-move a rook when dragging a king
    });
}

function selectTool(tool) {
    editorTool = tool;
    document.querySelectorAll('.tool-btn').forEach(b => {
        b.classList.toggle('selected', b.dataset.tool === tool);
    });

    const hint = document.getElementById('editor-hint');
    if (tool === 'move') {
        hint.innerText = 'Drag pieces to move them. Drag a piece off the board to delete it.';
    } else if (tool === 'erase') {
        hint.innerText = 'Click a piece to remove it.';
    } else {
        const [color, role] = tool.split('-');
        hint.innerText = `Click any square to place a ${color} ${role}.`;
    }
    applyEditorInteraction();
}

function handleEditorClick(evt) {
    if (editorTool === 'move') return;
    const square = eventToSquare(evt);
    if (!square) return;
    setEditorError('');

    if (editorTool === 'erase') {
        ground.setPieces(new Map([[square, undefined]]));
        return;
    }

    const [color, role] = editorTool.split('-');
    if (role === 'pawn' && (square[1] === '1' || square[1] === '8')) {
        setEditorError('Pawns cannot go on the first or last rank.');
        return;
    }

    const changes = new Map();
    if (role === 'king') {
        // Only one king per side: placing a king moves the existing one
        ground.state.pieces.forEach((p, key) => {
            if (p.role === 'king' && p.color === color) changes.set(key, undefined);
        });
    }
    changes.set(square, { role, color });
    ground.setPieces(changes);
}

function openEditor() {
    if (editorActive) return;
    if (movePending || rentBusy) {
        showFloatingText('Wait for the turn to finish!', '#ffd54f');
        return;
    }
    clearRentFx();   // e.g. a Rent Mode game-over screen that is about to pop up
    closeGameOverModal();
    clearShopSelection();
    editorActive = true;
    updateModeUI();

    document.getElementById('game-sidebar').classList.add('hidden');
    document.getElementById('editor-panel').classList.remove('hidden');
    document.getElementById('open-editor-btn').classList.add('hidden');
    setEditorError('');

    // Start from whatever position is on the board right now
    ground.cancelMove();
    ground.set({
        fen: fenHistory[currentDisplayIndex].split(' ')[0],
        lastMove: undefined,
    });
    selectTool('move');
}

function closeEditor() {
    if (!editorActive) return;
    editorActive = false;

    document.getElementById('editor-panel').classList.add('hidden');
    document.getElementById('game-sidebar').classList.remove('hidden');
    document.getElementById('open-editor-btn').classList.remove('hidden');

    // Restore normal game interaction
    ground.cancelMove();
    ground.set({
        movable: { free: false },
        draggable: { deleteOnDropOff: false },
        selectable: { enabled: true },
        premovable: { enabled: true },
        autoCastle: true,
        lastMove: undefined,
    });
    clearShopSelection();
    updateBoardState();
}

function startCustomGame() {
    const money = parseInt(document.getElementById('custom-money').value, 10);
    if (!Number.isFinite(money) || money < 0) {
        setEditorError('Enter a valid starting amount.');
        return;
    }

    fetch('/start_custom', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ placement: ground.getFen(), money: money })
    })
    .then(r => r.json().then(data => ({ ok: r.ok, data })))
    .then(({ ok, data }) => {
        if (!ok || data.error) {
            setEditorError(data.error || 'Could not start game.');
            return;
        }
        if (!chess.load(data.fen)) {
            setEditorError('Position was rejected by the move generator.');
            return;
        }
        applyModeData(data);
        movesSurvived = data.moves_survived;
        playerMoney = data.money;
        updateMoneyDisplay();
        fenHistory = data.move_history.slice();
        currentDisplayIndex = fenHistory.length - 1;
        closeEditor();
        showFloatingText('Custom game started!', '#4caf50');
    })
    .catch(err => {
        console.error('Custom start failed:', err);
        setEditorError('Server error - is the app running?');
    });
}

// ---------- mode menu ----------

function startMode(mode) {
    fetch('/start_mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: mode })
    })
    .then(r => r.json().then(data => ({ ok: r.ok, data })))
    .then(({ ok, data }) => {
        if (!ok || data.error) {
            showFloatingText(data.error || 'Could not start mode', '#f44336');
            return;
        }
        gameMode = data.mode;
        gameIncome = data.income;
        applyModeData(data);
        movesSurvived = data.moves_survived || 0;
        playerMoney = data.money;
        chess.load(data.fen);
        fenHistory = data.move_history.slice();
        currentDisplayIndex = fenHistory.length - 1;
        document.getElementById('custom-money').value = data.money;
        clearRentFx();

        closeGameOverModal();
        clearShopSelection();
        updateMoneyDisplay();
        updateBoardState();
        document.getElementById('mode-menu').classList.add('hidden');

        if (gameMode === 'broke') {
            showFloatingText(`Broke Mode: +$${fmt(gameIncome)} per move`, '#ffd54f');
        } else if (gameMode === 'ladder') {
            showFloatingText(`Stage 1: $${fmt(ladderBudget)}`, '#ffd54f');
        } else if (gameMode === 'rent') {
            showFloatingText(rentStages[rentStage - 1].label, '#ffd54f');
        } else if (gameMode === 'premium') {
            showFloatingText('Spend wisely...', '#ffd54f');
        }
    })
    .catch(err => {
        console.error('Start mode failed:', err);
        showFloatingText('Server error!', '#f44336');
    });
}

// ---------- Budget Ladder ----------

// Apply a fresh stage snapshot from /next_ladder_stage or /retry_ladder_stage.
function applyLadderState(data) {
    gameMode = data.mode;
    applyModeData(data);
    movesSurvived = data.moves_survived || 0;
    playerMoney = data.money;
    document.getElementById('custom-money').value = data.money;
    chess.load(data.fen);
    fenHistory = data.move_history.slice();
    currentDisplayIndex = fenHistory.length - 1;
    clearRentFx();
    closeGameOverModal();
    clearShopSelection();
    updateMoneyDisplay();
    updateBoardState();
}

function goLadderStage(endpoint) {
    fetch(endpoint, { method: 'POST' })
    .then(r => r.json().then(data => ({ ok: r.ok, data })))
    .then(({ ok, data }) => {
        if (!ok || data.error) {
            showFloatingText(data.error || 'Could not change stage', '#f44336');
            return;
        }
        applyLadderState(data);
        showFloatingText(gameMode === 'rent'
            ? rentStages[rentStage - 1].label
            : `Stage ${ladderStage}: $${fmt(ladderBudget)}`, '#ffd54f');
    })
    .catch(err => {
        console.error('Ladder stage failed:', err);
        showFloatingText('Server error!', '#f44336');
    });
}

function useFreeze() {
    if (!hasPowers() || movePending) return;
    if (freezeActive) {
        showFloatingText('Already active - make your move!', '#4fc3f7');
        return;
    }
    if (playerMoney < FREEZE_COST) {
        showFloatingText('Not enough money!', '#f44336');
        return;
    }
    fetch('/use_freeze', { method: 'POST' })
    .then(r => r.json())
    .then(data => {
        if (data.error) {
            showFloatingText(data.error, '#f44336');
            return;
        }
        applyModeData(data);
        playerMoney = data.money;
        updateMoneyDisplay();
        showFloatingText(gameMode === 'premium' ? 'You get two moves!' : 'Stockfish Frozen! Move again!', '#4fc3f7');
    })
    .catch(err => {
        console.error('Freeze failed:', err);
        showFloatingText('Freeze error!', '#f44336');
    });
}

function toggleNuke() {
    if (!hasPowers() || movePending) return;
    if (nukeArmed) {          // second click cancels
        clearShopSelection();
        updateBoardState();
        return;
    }
    if (playerMoney < NUKE_COST) {
        showFloatingText('Not enough money!', '#f44336');
        return;
    }
    clearShopSelection();     // drop any selected shop piece first
    nukeArmed = true;
    document.getElementById('shop-hint').innerText =
        'Click any square to nuke it and the 8 around it (Esc to cancel).';
    updateModeUI();
    updateBoardState();
}

function attemptNuke(square) {
    fetch('/use_nuke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ square: square })
    })
    .then(r => r.json())
    .then(data => {
        if (data.error) {
            showFloatingText(data.error, '#f44336');   // stay armed so another square can be picked
            return;
        }
        applyModeData(data);
        playerMoney = data.money;
        if (data.moves_survived !== undefined) movesSurvived = data.moves_survived;
        chess.load(data.fen);
        fenHistory = data.move_history.slice();
        currentDisplayIndex = fenHistory.length - 1;
        clearShopSelection();
        updateMoneyDisplay();
        updateBoardState();
        showNukeBlast(square);
        showFloatingText('ORBITAL NUKE!', '#ff5722');
        if (data.game_over) triggerGameOverModal();
    })
    .catch(err => {
        console.error('Nuke failed:', err);
        showFloatingText('Nuke error!', '#f44336');
    });
}

// Position a 3x3-square overlay centred on a board square (used by the reticle and the blast)
function placeBlastBox(el, square) {
    const file = 'abcdefgh'.indexOf(square[0]);
    const rank = parseInt(square[1], 10);
    el.style.left = ((file + 0.5) * 12.5) + '%';
    el.style.top = ((8 - rank + 0.5) * 12.5) + '%';
}

// Hover preview of the exact nuke blast radius
function showNukeReticle(square) {
    const container = document.getElementById('floating-text-container');
    if (!container) return;
    let el = document.getElementById('nuke-reticle');
    if (!el) {
        el = document.createElement('div');
        el.id = 'nuke-reticle';
        container.appendChild(el);
    }
    placeBlastBox(el, square);
}

function hideNukeReticle() {
    const el = document.getElementById('nuke-reticle');
    if (el) el.remove();
}

// Explosion flash over the 3x3 area centred on the target square
function showNukeBlast(square) {
    const container = document.getElementById('floating-text-container');
    if (!container) return;
    const file = 'abcdefgh'.indexOf(square[0]);
    const rank = parseInt(square[1], 10);
    const el = document.createElement('div');
    el.className = 'nuke-blast';
    el.style.left = ((file + 0.5) * 12.5) + '%';
    el.style.top = ((8 - rank + 0.5) * 12.5) + '%';
    container.appendChild(el);
    setTimeout(() => el.remove(), 1200);
}

// ---------- Even More Pay To Win ----------

function useBribe() {
    if (gameMode !== 'premium' || movePending) return;
    if (bribeActive) {
        showFloatingText('Already bribed - make your move!', '#81c784');
        return;
    }
    if (playerMoney < BRIBE_COST) {
        showFloatingText('Not enough money!', '#f44336');
        return;
    }
    fetch('/use_bribe', { method: 'POST' })
    .then(r => r.json())
    .then(data => {
        if (data.error) {
            showFloatingText(data.error, '#f44336');
            return;
        }
        applyModeData(data);
        playerMoney = data.money;
        updateMoneyDisplay();
        showFloatingText('Bribe accepted!', '#81c784');
    })
    .catch(err => {
        console.error('Bribe failed:', err);
        showFloatingText('Bribe error!', '#f44336');
    });
}

// Buy Their Piece and Teleport are aimed on the board. Clicking the button again cancels.
function togglePower(power) {
    if (gameMode !== 'premium' || movePending) return;
    if (armedPower === power) {
        clearShopSelection();
        updateBoardState();
        return;
    }
    const cost = power === 'steal' ? Math.min(...Object.values(STEAL_COSTS)) : TELEPORT_COST;
    if (playerMoney < cost) {
        showFloatingText('Not enough money!', '#f44336');
        return;
    }
    if (isViewingHistory()) currentDisplayIndex = fenHistory.length - 1;
    clearShopSelection();     // drop any other selection first
    armedPower = power;
    if (power === 'steal') showPriceTags();
    document.getElementById('shop-hint').innerText = power === 'steal'
        ? "Click one of Stockfish's pieces to buy it (Esc to cancel)."
        : 'Click one of your pieces, then an empty square (Esc to cancel).';
    updateModeUI();
    updateBoardState();
}

function disarmPower() {
    armedPower = null;
    teleportFrom = null;
    document.querySelectorAll('.price-tag').forEach(el => el.remove());
    if (ground) ground.setAutoShapes([]);
}

// Price tags on every Stockfish piece that can be bought
function showPriceTags() {
    const container = document.getElementById('floating-text-container');
    chess.SQUARES.forEach(square => {
        const piece = chess.get(square);
        if (!piece || piece.color !== 'b' || piece.type === 'k') return;
        if (piece.type === 'p' && square[1] === '7') return;   // not for sale
        const cost = STEAL_COSTS[piece.type];
        const el = document.createElement('div');
        el.className = 'price-tag' + (playerMoney < cost ? ' unaffordable' : '');
        el.textContent = '$' + fmt(cost / 1000) + 'k';
        el.style.left = ('abcdefgh'.indexOf(square[0]) * 12.5) + '%';
        el.style.top = ((8 - parseInt(square[1], 10)) * 12.5) + '%';
        container.appendChild(el);
    });
}

function handlePowerClick(square) {
    const piece = chess.get(square);
    if (armedPower === 'steal') {
        if (!piece || piece.color !== 'b') return;
        buyBoardPower('/steal_piece', { square: square }, 'SOLD!');
        return;
    }
    if (piece && piece.color === 'w') {        // pick up, or change your mind
        teleportFrom = square;
        ground.setAutoShapes([{ orig: square, brush: 'green' }]);
        updateModeUI();
    } else if (teleportFrom && !piece) {
        buyBoardPower('/teleport_piece', { from: teleportFrom, to: square }, 'TELEPORT!');
    }
}

function buyBoardPower(url, body, message) {
    fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    })
    .then(r => r.json())
    .then(data => {
        if (data.error) {
            showFloatingText(data.error, '#f44336');   // stay armed so another square can be picked
            return;
        }
        applyModeData(data);
        playerMoney = data.money;
        chess.load(data.fen);
        fenHistory = data.move_history.slice();
        currentDisplayIndex = fenHistory.length - 1;
        clearShopSelection();
        updateMoneyDisplay();
        updateBoardState();
        showFloatingText(`${message} -$${fmt(data.cost)}`, '#ffd54f');
    })
    .catch(err => {
        console.error('Power failed:', err);
        showFloatingText('Purchase error!', '#f44336');
    });
}
