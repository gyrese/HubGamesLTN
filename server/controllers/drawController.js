const drawGameManager = require('../drawGameManager');

const HOST_GRACE_MS = 90_000;      // 90s avant suppression de la room si hôte déconnecté
const DRAWER_GRACE_MS = 12_000;    // Le dessinateur a 12s pour revenir (veille, wifi) avant fin de manche
const ROUND_END_DELAY_MS = 9_000;  // Durée de l'écran « le mot était… » avant la manche suivante
const drawHostDisconnectTimers = new Map();

// B9 — rate-limit strokes : max 60 strokes/s par socket
const strokeRateMap = new Map(); // socketId → { count, resetAt }
function isStrokeAllowed(socketId) {
    const now = Date.now();
    const entry = strokeRateMap.get(socketId);
    if (!entry || now > entry.resetAt) {
        strokeRateMap.set(socketId, { count: 1, resetAt: now + 1000 });
        return true;
    }
    if (entry.count >= 60) return false;
    entry.count++;
    return true;
}

// Rate-limit dédié aux fragments de trait en cours (relayés, jamais stockés).
// Le client émet ~16/s ; on laisse de la marge sans permettre un flood.
const liveStrokeRateMap = new Map(); // socketId → { count, resetAt }
function isLiveStrokeAllowed(socketId) {
    const now = Date.now();
    const entry = liveStrokeRateMap.get(socketId);
    if (!entry || now > entry.resetAt) {
        liveStrokeRateMap.set(socketId, { count: 1, resetAt: now + 1000 });
        return true;
    }
    if (entry.count >= 40) return false;
    entry.count++;
    return true;
}

const canControlDrawGame = (room, socketId) => {
    if (!room) return false;
    if (room.hostId === socketId) return true;
    return !!(room.remoteIds && room.remoteIds.includes(socketId));
};

// Certains clients émettent sans accusé de réception : on ne plante pas pour autant.
const safeCb = (cb) => (typeof cb === 'function' ? cb : () => {});

/* ── Déroulé autoritaire ─────────────────────────────────────────────
 * Le serveur termine les manches (chrono, tout le monde a trouvé, dessinateur
 * parti) et enchaîne la suivante. L'hôte n'est plus indispensable au
 * déroulé : une TV qui se recharge ou un onglet en arrière-plan ne bloque
 * plus la partie.
 */

function setTimer(room, key, fn, delay) {
    if (!room.timers) room.timers = {};
    if (room.timers[key]) clearTimeout(room.timers[key]);
    room.timers[key] = setTimeout(() => { room.timers[key] = null; fn(); }, Math.max(0, delay));
}

function clearTimer(room, key) {
    const t = room?.timers?.[key];
    if (!t) return;
    if (Array.isArray(t)) t.forEach(clearTimeout); else clearTimeout(t);
    room.timers[key] = null;
}

function emitRoundStart(io, roomCode, result, eventName) {
    io.to(`draw-${roomCode}`).emit(eventName, {
        round: result.round,
        totalRounds: result.totalRounds,
        drawerId: result.drawerId,
        drawerName: result.drawerName,
        wordCategory: result.word.category,
        wordLength: result.word.word.length,
        wordMask: result.wordMask,
        timePerRound: result.timePerRound,
        roundStartTime: result.roundStartTime
    });
    // Le mot ne part qu'au dessinateur
    io.to(result.drawerId).emit('draw-your-word', {
        word: result.word.word,
        category: result.word.category,
        hint: result.word.hint
    });
    scheduleRound(io, roomCode);
}

/** Minuteurs d'une manche : fin au chrono + indices progressifs. */
function scheduleRound(io, roomCode) {
    const room = drawGameManager.getRoom(roomCode);
    if (!room) return;
    clearTimer(room, 'hints');
    const elapsed = Date.now() - room.roundStartTime;
    const total = room.timePerRound * 1000;

    // B2 — fin de manche serveur, à l'heure exacte (+300 ms de marge réseau)
    setTimer(room, 'round', () => {
        const current = drawGameManager.getRoom(roomCode);
        if (!current || current.gameState !== 'PLAYING') return;
        finishRound(io, roomCode);
    }, total - elapsed + 300);

    room.timers.hints = drawGameManager.HINT_FRACTIONS.map(f => setTimeout(() => {
        const current = drawGameManager.getRoom(roomCode);
        if (!current || current.gameState !== 'PLAYING') return;
        const mask = drawGameManager.revealHint(current);
        if (mask) io.to(`draw-${roomCode}`).emit('draw-hint', { wordMask: mask });
    }, total * f - elapsed));
}

/** Termine la manche (idempotent) et programme la suivante. */
function finishRound(io, roomCode, opts = {}) {
    const room = drawGameManager.getRoom(roomCode);
    if (!room || room.gameState !== 'PLAYING') return null;
    clearTimer(room, 'round');
    clearTimer(room, 'hints');
    clearTimer(room, 'drawerGrace');

    const result = drawGameManager.endRound(roomCode, opts);
    if (!result.success) return result;

    room.nextRoundAt = Date.now() + ROUND_END_DELAY_MS;
    io.to(`draw-${roomCode}`).emit('draw-round-ended', {
        ...room.lastRoundEnd,
        nextRoundAt: room.nextRoundAt
    });
    setTimer(room, 'next', () => advance(io, roomCode), ROUND_END_DELAY_MS);
    return result;
}

/** Passe à la manche suivante, ou au podium. */
async function advance(io, roomCode) {
    const room = drawGameManager.getRoom(roomCode);
    if (!room || room.gameState !== 'ROUND_END') return { error: 'La manche n\'est pas terminée' };
    clearTimer(room, 'next');

    const result = await drawGameManager.nextRound(roomCode);
    if (result.gameOver) {
        io.to(`draw-${roomCode}`).emit('draw-game-over', { results: result.results, awards: result.awards });
        console.log(`[DRAW] Game over in room ${roomCode}`);
    } else if (result.success) {
        emitRoundStart(io, roomCode, result, 'draw-next-round');
    }
    return result;
}

/** Après un départ de devineur, les présents ont peut-être tous trouvé. */
function checkAllGuessed(io, roomCode) {
    const room = drawGameManager.getRoom(roomCode);
    if (room && room.gameState === 'PLAYING' && drawGameManager.allGuessed(room)) {
        io.to(`draw-${roomCode}`).emit('draw-all-guessed');
        finishRound(io, roomCode);
    }
}

/** Charge utile de (re)connexion d'un joueur : on n'envoie jamais d'objet interne. */
function joinPayload(result) {
    const snap = drawGameManager.snapshotFor(result.room, result.player);
    return {
        success: true,
        reconnected: !!result.reconnected,
        lateJoin: !!result.lateJoin,
        ...snap,
        // Compatibilité : l'ancien client lisait currentWord
        currentWord: snap.isDrawer
            ? snap.myWord
            : (snap.wordLength ? { category: snap.wordCategory, wordLength: snap.wordLength } : null)
    };
}

module.exports = {
    handleConnection: (io, socket) => {
        const clientId = socket.handshake?.auth?.clientId || null;

        socket.on('draw-create-room', (payload, callback) => {
            const cb = safeCb(callback);
            const roomCode = drawGameManager.createRoom(socket.id, payload?.settings || {});
            socket.join(`draw-${roomCode}`);
            cb({ roomCode, remoteToken: drawGameManager.getRoom(roomCode)?.remoteToken });
            console.log(`[DRAW] Room created: ${roomCode} by ${socket.id}`);
        });

        // Reconnexion de l'hôte (rechargement d'onglet / coupure réseau).
        socket.on('draw-host-reconnect', ({ roomCode } = {}, callback) => {
            const cb = safeCb(callback);
            try {
                const room = drawGameManager.getRoom(roomCode);
                if (!room) { cb({ error: 'Salon introuvable' }); return; }

                if (drawHostDisconnectTimers.has(roomCode)) {
                    clearTimeout(drawHostDisconnectTimers.get(roomCode));
                    drawHostDisconnectTimers.delete(roomCode);
                    console.log(`[DRAW] Host reconnect: timer de grâce annulé pour ${roomCode}`);
                }

                room.hostId = socket.id;
                room.hostDisconnected = false;
                socket.join(`draw-${roomCode}`);

                const snap = drawGameManager.snapshotFor(room, null);
                cb({
                    success: true,
                    roomCode,
                    remoteToken: room.remoteToken,
                    settings: room.settings,
                    players: drawGameManager.getPlayersInRoom(roomCode),
                    ...snap,
                    drawerName: snap.currentDrawerName,
                    guessedIds: Array.from(room.guessedThisRound || [])
                });
                socket.to(`draw-${roomCode}`).emit('draw-host-reconnected');
                console.log(`[DRAW] Host reconnected to room ${roomCode} (${room.gameState})`);
            } catch (error) {
                console.error('[DRAW] Error in draw-host-reconnect:', error);
                cb({ error: 'Erreur serveur' });
            }
        });

        socket.on('draw-get-categories', async (_data, callback) => {
            const cb = safeCb(callback);
            try {
                const { getCategories } = require('../drawWords');
                cb({ categories: await getCategories() });
            } catch {
                cb({ categories: [] });
            }
        });

        socket.on('draw-join-room', ({ roomCode, playerName, avatar } = {}, callback) => {
            const cb = safeCb(callback);
            try {
                const code = String(roomCode || '').toUpperCase();
                const result = drawGameManager.joinRoom(code, socket.id, playerName, avatar, clientId);
                if (result.error) { cb({ error: result.error }); return; }

                socket.join(`draw-${code}`);
                const room = result.room;

                // Le dessinateur revient à temps : la manche continue.
                if (result.reconnected && room.gameState === 'PLAYING' && room.currentDrawerId === socket.id && room.timers?.drawerGrace) {
                    clearTimer(room, 'drawerGrace');
                    io.to(`draw-${code}`).emit('draw-drawer-back', { drawerName: result.player.name });
                }

                cb(joinPayload(result));
                console.log(`[DRAW] ${result.player.name} ${result.reconnected ? 'reconnected to' : result.lateJoin ? 'late joined' : 'joined'} room ${code}`);
                io.to(`draw-${code}`).emit('draw-player-joined', drawGameManager.getPlayersInRoom(code));
            } catch (error) {
                console.error('[DRAW] Error in join-room:', error);
                cb({ error: 'Erreur serveur lors de la connexion.' });
            }
        });

        // Télécommande
        socket.on('draw-join-remote', ({ roomCode, token } = {}, callback) => {
            const cb = safeCb(callback);
            try {
                const room = drawGameManager.getRoom(roomCode);
                if (!room) { cb({ error: 'Salon introuvable' }); return; }
                if (!token || token !== room.remoteToken) {
                    cb({ error: 'Lien de télécommande invalide. Scanne le QR code affiché sur la TV.' });
                    return;
                }
                if (!room.remoteIds) room.remoteIds = [];
                if (!room.remoteIds.includes(socket.id)) room.remoteIds.push(socket.id);
                socket.join(`draw-${roomCode}`);
                const snap = drawGameManager.snapshotFor(room, null);
                cb({
                    success: true,
                    roomCode,
                    settings: room.settings,
                    players: drawGameManager.getPlayersInRoom(roomCode),
                    ...snap,
                    drawerName: snap.currentDrawerName
                });
            } catch (error) {
                console.error('[DRAW] Error in join-remote:', error);
                cb({ error: 'Erreur serveur lors de la connexion.' });
            }
        });

        socket.on('draw-update-settings', ({ roomCode, settings } = {}) => {
            const room = drawGameManager.getRoom(roomCode);
            if (!room || !canControlDrawGame(room, socket.id) || !settings) return;
            drawGameManager.applySettings(room, settings);
            io.to(`draw-${roomCode}`).emit('draw-settings-updated', {
                timePerRound: room.timePerRound,
                categories: room.settings.categories,
                roundsPerPlayer: room.settings.roundsPerPlayer
            });
        });

        socket.on('draw-start-game', async ({ roomCode, settings } = {}, callback) => {
            const cb = safeCb(callback);
            const room = drawGameManager.getRoom(roomCode);
            if (!room || !canControlDrawGame(room, socket.id)) {
                cb({ error: 'Room not found or not authorized' });
                return;
            }
            if (settings && room.gameState === 'LOBBY') drawGameManager.applySettings(room, settings);

            const result = await drawGameManager.startGame(roomCode);
            if (!result.success) { cb({ error: result.error }); return; }

            cb({
                success: true,
                round: result.round,
                totalRounds: result.totalRounds,
                drawerId: result.drawerId,
                timePerRound: result.timePerRound,
                roundStartTime: result.roundStartTime
            });
            emitRoundStart(io, roomCode, result, 'draw-game-started');
            console.log(`[DRAW] Game started in room ${roomCode}`);
        });

        socket.on('draw-restart-game', ({ roomCode } = {}, callback) => {
            const cb = safeCb(callback);
            const room = drawGameManager.getRoom(roomCode);
            if (!room || !canControlDrawGame(room, socket.id)) { cb({ error: 'Not authorized' }); return; }

            const result = drawGameManager.restartGame(roomCode);
            if (!result.success) { cb({ error: result.error }); return; }
            cb({ success: true, players: drawGameManager.getPlayersInRoom(roomCode) });
            io.to(`draw-${roomCode}`).emit('draw-game-restarted');
            io.to(`draw-${roomCode}`).emit('draw-player-joined', drawGameManager.getPlayersInRoom(roomCode));
        });

        socket.on('draw-kick-player', ({ roomCode, playerId } = {}, callback) => {
            const cb = safeCb(callback);
            const room = drawGameManager.getRoom(roomCode);
            if (!room || room.hostId !== socket.id) { cb({ error: 'Unauthorized' }); return; }

            const result = drawGameManager.kickPlayer(roomCode, playerId);
            if (!result.success) { cb({ error: result.error }); return; }

            cb({ success: true });
            io.to(playerId).emit('draw-kicked');
            io.sockets.sockets.get(playerId)?.leave(`draw-${roomCode}`);
            io.to(`draw-${roomCode}`).emit('draw-player-left', drawGameManager.getPlayersInRoom(roomCode));

            if (result.wasDrawer) {
                finishRound(io, roomCode, { drawerLeft: true });
            } else {
                checkAllGuessed(io, roomCode);
            }
        });

        // Dessin — synchronisation temps réel
        socket.on('draw-stroke', ({ roomCode, stroke } = {}) => {
            const room = drawGameManager.getRoom(roomCode);
            if (!room || room.gameState !== 'PLAYING') return;
            if (room.currentDrawerId !== socket.id) return;
            if (!isStrokeAllowed(socket.id)) return;
            drawGameManager.addStroke(roomCode, stroke);
            socket.to(`draw-${roomCode}`).emit('draw-stroke', stroke);
        });

        // Fragments du trait en cours : relayés tels quels, non stockés. C'est le
        // 'draw-stroke' final (même id) qui fait foi.
        socket.on('draw-stroke-live', ({ roomCode, id, color, size, brush, points } = {}) => {
            const room = drawGameManager.getRoom(roomCode);
            if (!room || room.gameState !== 'PLAYING') return;
            if (room.currentDrawerId !== socket.id) return;
            if (!id || !Array.isArray(points) || points.length === 0) return;
            if (!isLiveStrokeAllowed(socket.id)) return;
            socket.to(`draw-${roomCode}`).emit('draw-stroke-live', { id, color, size, brush, points });
        });

        socket.on('draw-clear', ({ roomCode } = {}) => {
            const room = drawGameManager.getRoom(roomCode);
            if (!room || room.currentDrawerId !== socket.id) return;
            drawGameManager.clearCanvas(roomCode);
            socket.to(`draw-${roomCode}`).emit('draw-clear');
        });

        socket.on('draw-undo', ({ roomCode } = {}) => {
            const room = drawGameManager.getRoom(roomCode);
            if (!room || room.currentDrawerId !== socket.id) return;
            if (room.canvasHistory.length > 0) {
                room.canvasHistory.pop();
                // socket.to : le dessinateur a déjà retiré le trait en local
                socket.to(`draw-${roomCode}`).emit('draw-undo-stroke');
            }
        });

        socket.on('draw-submit-guess', ({ roomCode, guess } = {}, callback) => {
            const cb = safeCb(callback);
            const result = drawGameManager.submitGuess(roomCode, socket.id, guess);
            const room = drawGameManager.getRoom(roomCode);
            const player = room?.players.get(socket.id);

            if (result.success && result.correct) {
                cb({ success: true, correct: true, points: result.points, rank: result.rank, word: result.word });
                // Scores à jour pour le classement live de l'hôte
                io.to(`draw-${roomCode}`).emit('draw-player-guessed', {
                    playerId: socket.id,
                    playerName: player?.name,
                    rank: result.rank,
                    points: result.points,
                    players: drawGameManager.getPlayersInRoom(roomCode)
                });
                if (result.allGuessed) {
                    io.to(`draw-${roomCode}`).emit('draw-all-guessed');
                    finishRound(io, roomCode);
                }
            } else if (result.closeMatch) {
                cb({ success: false, closeMatch: true, message: result.message });
                io.to(`draw-${roomCode}`).emit('draw-close-guess', { playerName: player?.name });
            } else if (result.error) {
                cb(result);
            } else {
                cb({ success: false, correct: false });
                io.to(`draw-${roomCode}`).emit('draw-incorrect-guess', { playerName: player?.name, guess: result.guess });
            }
        });

        // L'hôte termine la manche à la main
        socket.on('draw-end-round', ({ roomCode } = {}, callback) => {
            const cb = safeCb(callback);
            const room = drawGameManager.getRoom(roomCode);
            if (!room) { cb({ error: 'Room not found' }); return; }
            if (!canControlDrawGame(room, socket.id)) { cb({ error: 'Not authorized' }); return; }
            if (room.gameState === 'ROUND_END') { cb({ success: true, alreadyEnded: true }); return; }
            const result = finishRound(io, roomCode);
            cb(result && result.success ? { success: true } : { error: result?.error || 'Impossible de terminer la manche' });
        });

        // L'hôte passe l'écran de fin de manche
        socket.on('draw-next-round', async ({ roomCode } = {}, callback) => {
            const cb = safeCb(callback);
            const room = drawGameManager.getRoom(roomCode);
            if (!room) { cb({ error: 'Room not found' }); return; }
            if (!canControlDrawGame(room, socket.id)) { cb({ error: 'Not authorized' }); return; }
            const result = await advance(io, roomCode);
            cb(result.error ? { error: result.error } : { success: true, gameOver: !!result.gameOver });
        });

        // Le dessinateur change de mot (pénalité)
        socket.on('draw-skip-word', async ({ roomCode } = {}, callback) => {
            const cb = safeCb(callback);
            const result = await drawGameManager.skipWord(roomCode, socket.id);
            if (!result || result.error) {
                cb({ error: result?.error || 'Erreur lors du changement de mot' });
                return;
            }

            const newWord = result.word;
            const room = drawGameManager.getRoom(roomCode);
            const drawerName = room?.players.get(socket.id)?.name || '';

            cb({
                success: true,
                word: newWord.word,
                category: newWord.category,
                hint: newWord.hint,
                myScore: result.drawerScore
            });

            io.to(`draw-${roomCode}`).emit('draw-word-skipped', {
                wordCategory: newWord.category,
                wordLength: newWord.word.length,
                wordMask: result.wordMask,
                players: result.players,
                drawerName,
                penalty: drawGameManager.SKIP_PENALTY
            });
            io.to(`draw-${roomCode}`).emit('draw-clear');
            console.log(`[DRAW] Word skipped in room ${roomCode} by ${drawerName}`);
        });

        socket.on('disconnect', () => {
            strokeRateMap.delete(socket.id);
            liveStrokeRateMap.delete(socket.id);

            const drawResult = drawGameManager.removePlayer(socket.id);
            if (!drawResult) return;
            const { roomCode } = drawResult;

            if (drawResult.isHost) {
                // B5 — grâce de 90s : la partie continue sans l'hôte entre-temps
                const timer = setTimeout(() => {
                    drawHostDisconnectTimers.delete(roomCode);
                    const room = drawGameManager.getRoom(roomCode);
                    if (!room || !room.hostDisconnected) return;
                    io.to(`draw-${roomCode}`).emit('draw-host-disconnected');
                    drawGameManager.deleteRoom(roomCode);
                    console.log(`[DRAW] Room ${roomCode} supprimée après délai de grâce`);
                }, HOST_GRACE_MS);
                drawHostDisconnectTimers.set(roomCode, timer);
                console.log(`[DRAW] Hôte déconnecté de ${roomCode}, délai de grâce ${HOST_GRACE_MS / 1000}s`);
                return;
            }

            io.to(`draw-${roomCode}`).emit('draw-player-left', drawGameManager.getPlayersInRoom(roomCode));
            const room = drawResult.room;

            if (drawResult.wasDrawer && room.gameState === 'PLAYING') {
                // Le dessinateur a peut-être juste verrouillé son téléphone : on l'attend.
                const drawerName = drawResult.player?.name || '';
                io.to(`draw-${roomCode}`).emit('draw-drawer-away', { drawerName, graceMs: DRAWER_GRACE_MS });
                setTimer(room, 'drawerGrace', () => {
                    const current = drawGameManager.getRoom(roomCode);
                    if (!current || current.gameState !== 'PLAYING') return;
                    const drawer = current.players.get(current.currentDrawerId);
                    if (drawer && !drawer.disconnected) return;
                    const end = finishRound(io, roomCode, { drawerLeft: true });
                    if (end?.success) io.to(`draw-${roomCode}`).emit('draw-drawer-left', { word: end.word });
                }, DRAWER_GRACE_MS);
            } else {
                checkAllGuessed(io, roomCode);
            }
        });
    }
};
