import { Chessground } from 'https://esm.sh/chessground';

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

const PIECE_COSTS = { p: 10000, n: 30000, b: 30000, r: 50000, q: 90000 };
const TAKEBACK_COST = 20000;
const REVIVE_COST = 50000;

const fmt = n => n.toLocaleString('en-US');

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
        label.innerText = gameMode === 'broke'
            ? `💸 Broke Mode (+$${fmt(gameIncome)}/move)`
            : 'Classic Mode';
    }
    if (moves) moves.innerText = `Moves: ${movesSurvived}`;
}

function updateMoneyDisplay() {
    document.getElementById('money-amount').innerText = '$' + fmt(playerMoney);
    updateStatsDisplay();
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
    if (isViewingHistory()) return;
    if (selectedShopPiece) return; // shop mode disables normal moves

    const moveObj = chess.move({ from: orig, to: dest, promotion: 'q' });
    if (moveObj === null) {
        updateBoardState();
        return;
    }

    fetch('/make_move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: orig, to: dest, promotion: 'q' })
    })
    .then(r => {
        if (!r.ok) throw new Error('Server error ' + r.status);
        return r.json();
    })
    .then(data => {
        if (data.error) {
            chess.undo();
            showFloatingText(data.error, '#f44336');
            updateBoardState();
            return;
        }

        if (data.reward !== undefined) {
            const qualityColors = {
                brilliant: '#ff9800', excellent: '#4caf50', good: '#8bc34a',
                inaccuracy: '#ffc107', mistake: '#ff9800', blunder: '#f44336'
            };
            const color = qualityColors[data.quality] || '#4caf50';
            const label = data.quality.charAt(0).toUpperCase() + data.quality.slice(1);
            showFloatingText(`+$${fmt(data.reward)} (${label})`, color);
            if (data.income) {
                setTimeout(() => showFloatingText(`+$${fmt(data.income)} income`, '#ffd54f', '38%'), 350);
            }
        }

        if (data.moves_survived !== undefined) movesSurvived = data.moves_survived;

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
    });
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
    document.querySelectorAll('.shop-item').forEach(el => el.classList.remove('selected'));
    const hint = document.getElementById('shop-hint');
    if (hint) hint.innerText = 'Buy your army! Select a piece, then click an empty square';
}

// ---------- board rendering ----------

function updateBoardState() {
    if (editorActive) return; // the editor owns the board while it's open
    const viewing = isViewingHistory();
    const turnColor = chess.turn() === 'w' ? 'white' : 'black';
    const shopping = !!selectedShopPiece && !viewing;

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
        if (!selectedShopPiece) return;
        if (isViewingHistory()) return;
        // Ignore clicks on chessground pieces (those start drags); we only care about empty squares
        const square = eventToSquare(evt);
        if (!square) return;
        // Only allow drops on empty squares
        if (chess.get(square)) return;
        attemptDrop(square);
    });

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
        const newIndex = currentDisplayIndex + step;
        if (newIndex >= 0 && newIndex < fenHistory.length) {
            currentDisplayIndex = newIndex;
            clearShopSelection();
            updateBoardState();
        }
    },
    goToMove(target) {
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

    if (chess.in_checkmate()) {
        title.innerText = 'Checkmate!';
        if (playerLost) {
            title.style.color = '#ff5252';
            subtitle.innerText = `The bot defeated you. You made ${movesSurvived} move${movesSurvived === 1 ? '' : 's'}.`;
            reviveSection.style.display = 'block';
            startReviveCountdown();
        } else {
            title.style.color = '#4caf50';
            subtitle.innerText = 'You defeated the bot!';
        }
    } else {
        title.innerText = 'Game Over';
        subtitle.innerText = "It's a draw!";
    }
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
    closeGameOverModal();
    clearShopSelection();
    editorActive = true;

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
        movesSurvived = data.moves_survived || 0;
        playerMoney = data.money;
        chess.load(data.fen);
        fenHistory = data.move_history.slice();
        currentDisplayIndex = fenHistory.length - 1;
        document.getElementById('custom-money').value = data.money;

        closeGameOverModal();
        clearShopSelection();
        updateMoneyDisplay();
        updateBoardState();
        document.getElementById('mode-menu').classList.add('hidden');

        if (gameMode === 'broke') {
            showFloatingText(`Broke Mode: +$${fmt(gameIncome)} per move`, '#ffd54f');
        }
    })
    .catch(err => {
        console.error('Start mode failed:', err);
        showFloatingText('Server error!', '#f44336');
    });
}