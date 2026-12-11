/**
 * Draw Me — gestionnaire de salon (Pictionary en temps réel).
 *
 * Le serveur est l'autorité du déroulé : fin de manche au chrono, fin anticipée
 * quand tout le monde a trouvé, enchaînement automatique vers la manche
 * suivante. Le contrôleur pose les minuteurs ; ce module porte les règles.
 */

const crypto = require('crypto');
const RoomBase = require('./core/RoomBase');
const { getRandomWord } = require('./drawWords');

const CANVAS_HISTORY_MAX = 500; // B8 — limite mémoire
const DRAWER_BONUS_CAP = 160;   // Plafond de points du dessinateur par manche
const SKIP_PENALTY = 40;
const GUESS_MAX_LENGTH = 60;

// Indices progressifs : une lettre révélée à ces fractions du temps de manche.
const HINT_FRACTIONS = [0.5, 0.75];

const isLetter = (ch) => /[\p{L}\p{N}]/u.test(ch);

class DrawGameManager extends RoomBase {
    constructor() {
        super({
            logTag: 'DRAW',
            codeFormat: 'alpha6',
            endStates: ['GAME_END'],
            endedTtlMs: 30 * 60 * 1000,  // 30 min après GAME_END
            staleTtlMs: 90 * 60 * 1000   // 1h30 sans activité
        });
        this.SKIP_PENALTY = SKIP_PENALTY;
        this.HINT_FRACTIONS = HINT_FRACTIONS;
    }

    /**
     * Draw Me mesure l'inactivité sur le début de manche, pas sur la dernière
     * action : un salon dont plus personne ne dessine doit partir même si des
     * évènements réseau continuent d'arriver.
     */
    cleanupRooms() {
        const now = Date.now();
        for (const [code, room] of this.rooms) {
            if (room.gameState === 'GAME_END' && room.gameEndTime && (now - room.gameEndTime) > this.endedTtlMs) {
                this.deleteRoom(code);
                continue;
            }
            const ref = room.roundStartTime || room.createdAt || 0;
            if (this.activePlayers(room).length === 0 && (now - ref) > this.staleTtlMs) {
                this.deleteRoom(code);
            }
        }
    }

    defaultSettings() {
        return {
            roundsPerPlayer: 2,    // Nombre de fois que chaque joueur dessine
            timePerRound: 90,      // Secondes par manche
            categories: ['all'],   // Catégories de mots
            pointsForGuessing: 100,// Points pour deviner
            pointsForDrawer: 50,   // Points bonus pour le dessinateur si quelqu'un trouve
        };
    }

    /** Borne les réglages venus du client : un réglage absurde ne doit pas casser la partie. */
    sanitizeSettings(settings = {}) {
        const out = {};
        const rounds = Number(settings.roundsPerPlayer);
        if (Number.isFinite(rounds)) out.roundsPerPlayer = Math.min(5, Math.max(1, Math.round(rounds)));
        const time = Number(settings.timePerRound);
        if (Number.isFinite(time)) out.timePerRound = Math.min(240, Math.max(20, Math.round(time)));
        if (Array.isArray(settings.categories)) {
            const cats = settings.categories.filter(c => typeof c === 'string' && c.length < 60);
            out.categories = cats.length ? cats : ['all'];
        }
        return out;
    }

    applySettings(room, settings) {
        const clean = this.sanitizeSettings(settings);
        room.settings = { ...room.settings, ...clean };
        if (clean.timePerRound) room.timePerRound = clean.timePerRound;
        return room.settings;
    }

    createRoom(hostId, settings = {}) {
        return super.createRoom(hostId, this.sanitizeSettings(settings));
    }

    createRoomState(settings = {}) {
        return {
            // LOBBY, PLAYING, ROUND_END, GAME_END
            currentRound: 0,
            currentDrawerId: null, // Dessinateur de la manche en cours
            currentWord: null,     // { word, category, hint }
            revealedIdx: [],       // Positions de lettres révélées (indices)
            drawOrder: [],         // Identifiants dans l'ordre de passage
            drawQueue: [],         // File des dessinateurs (une entrée par manche)
            totalRounds: 0,
            timePerRound: settings.timePerRound || this.defaultSettings().timePerRound,
            roundStartTime: null,
            roundStartScores: {},  // id → score au début de la manche (gain de manche)
            canvasHistory: [],     // Tracés conservés pour les arrivants
            guessedThisRound: new Set(),
            usedWords: new Set(),  // Anti-doublon des mots joués dans la partie
            drawerScoreThisRound: 0,
            lastRoundEnd: null,    // Payload de fin de manche (reprise après rechargement)
            finalPayload: null,    // Payload de fin de partie (idem)
            nextRoundAt: null,     // Horodatage de l'enchaînement automatique
            gameEndTime: null,
            timers: {},            // Minuteurs posés par le contrôleur
            remoteIds: [],         // Sockets de télécommande
            // Jeton secret de la télécommande : le code du salon est affiché à
            // tout le bar, il ne suffit donc pas pour piloter la partie.
            remoteToken: crypto.randomBytes(9).toString('base64url')
        };
    }

    createPlayer(playerId, playerName, avatar, room) {
        const player = {
            id: playerId,
            name: playerName,
            avatar: avatar || null,
            score: 0,
            wordsGuessed: 0,
            timesDrawn: 0,
            correctGuesses: 0,
            disconnected: false
        };
        // Un arrivant en cours de partie n'entre pas dans l'ordre de passage :
        // il devine, mais ne dessinera pas dans cette partie.
        if (room.gameState === 'LOBBY') {
            room.drawOrder.push(playerId);
        } else if (room.roundStartScores) {
            room.roundStartScores[playerId] = 0;
        }
        return player;
    }

    /** Draw Me laisse entrer en cours de partie, en devineur. */
    canJoinMidGame() {
        return true;
    }

    /**
     * Inscription avec protection des homonymes : deux téléphones différents ne
     * peuvent pas porter le même pseudo en même temps. Sans ça, le second
     * « reprendrait » la place (et les points) du premier, encore connecté.
     * Le même appareil (même clientId) peut toujours revenir.
     */
    joinRoom(roomCode, playerId, playerName, avatar, clientId = null) {
        const room = this.rooms.get(roomCode);
        if (room) {
            const existingId = this.findPlayerIdByName(room, this.sanitizeName(playerName));
            const existing = existingId ? room.players.get(existingId) : null;
            if (existing && !existing.disconnected && existing.clientId && clientId && existing.clientId !== clientId) {
                return { error: 'Ce pseudo est déjà pris dans ce salon' };
            }
        }
        const result = super.joinRoom(roomCode, playerId, playerName, avatar);
        if (result.success && clientId) result.player.clientId = clientId;
        return result;
    }

    /** Le joueur revient avec un nouvel identifiant : toutes ses références le suivent. */
    onPlayerRejoin(room, oldId, newId) {
        const swap = (id) => (id === oldId ? newId : id);
        room.drawOrder = room.drawOrder.map(swap);
        room.drawQueue = (room.drawQueue || []).map(swap);
        if (room.currentDrawerId === oldId) room.currentDrawerId = newId;
        if (room.guessedThisRound?.has(oldId)) {
            room.guessedThisRound.delete(oldId);
            room.guessedThisRound.add(newId);
        }
        if (room.roundStartScores && oldId in room.roundStartScores) {
            room.roundStartScores[newId] = room.roundStartScores[oldId];
            delete room.roundStartScores[oldId];
        }
    }

    /**
     * Instantané de la partie pour un joueur (arrivée ou retour).
     * Le mot n'est donné en clair qu'au dessinateur de la manche en cours.
     */
    snapshotFor(room, player) {
        const drawerId = room.currentDrawerId;
        const isDrawer = !!player && drawerId === player.id && room.gameState === 'PLAYING';
        return {
            gameState: room.gameState,
            currentRound: room.currentRound,
            totalRounds: room.totalRounds,
            timePerRound: room.timePerRound,
            roundStartTime: room.roundStartTime,
            currentDrawerId: drawerId,
            currentDrawerName: room.players.get(drawerId)?.name || '',
            isDrawer,
            myWord: isDrawer ? room.currentWord : null,
            wordCategory: room.currentWord?.category || '',
            wordLength: room.currentWord?.word?.length || 0,
            wordMask: room.gameState === 'PLAYING' ? this.buildMask(room) : '',
            canvasHistory: room.gameState === 'PLAYING' ? room.canvasHistory : [],
            myScore: player ? player.score : 0,
            hasGuessed: player ? room.guessedThisRound.has(player.id) : false,
            roundEnd: room.gameState === 'ROUND_END' ? room.lastRoundEnd : null,
            gameOver: room.gameState === 'GAME_END' ? room.finalPayload : null,
            nextRoundAt: room.gameState === 'ROUND_END' ? room.nextRoundAt : null
        };
    }

    describeRejoin(room, player) {
        return this.snapshotFor(room, player);
    }

    describeJoin(room, player) {
        return this.snapshotFor(room, player);
    }

    getCurrentDrawerId(roomCode) {
        const room = this.rooms.get(roomCode);
        return room?.currentDrawerId || null;
    }

    /* ── Mot masqué et indices ─────────────────────────────────────── */

    /** « _ _ _   _ _ » : lettres masquées sauf révélées, espaces et tirets gardés. */
    buildMask(room) {
        const word = room.currentWord?.word;
        if (!word) return '';
        const revealed = new Set(room.revealedIdx || []);
        return Array.from(word).map((ch, i) => {
            if (!isLetter(ch)) return ch;
            return revealed.has(i) ? ch.toUpperCase() : '_';
        }).join('');
    }

    /** Nombre d'indices accordés pour ce mot : jamais assez pour le donner. */
    maxHints(room) {
        const word = room.currentWord?.word || '';
        const letters = Array.from(word).filter(isLetter).length;
        if (letters < 4) return 0;
        if (letters < 7) return 1;
        return 2;
    }

    /** Révèle une lettre au hasard. Renvoie le nouveau masque, ou null. */
    revealHint(room) {
        if (room.gameState !== 'PLAYING' || !room.currentWord) return null;
        if ((room.revealedIdx || []).length >= this.maxHints(room)) return null;
        const chars = Array.from(room.currentWord.word);
        const hidden = chars
            .map((ch, i) => (isLetter(ch) && !room.revealedIdx.includes(i) ? i : -1))
            .filter(i => i >= 0);
        if (hidden.length <= 1) return null;
        room.revealedIdx.push(hidden[Math.floor(Math.random() * hidden.length)]);
        return this.buildMask(room);
    }

    /* ── Déroulé ───────────────────────────────────────────────────── */

    /** Joueurs qui devinent cette manche (présents, hors dessinateur). */
    activeGuessers(room) {
        return this.activePlayers(room).filter(p => p.id !== room.currentDrawerId);
    }

    /** Tous les devineurs présents ont trouvé (et il y en a au moins un). */
    allGuessed(room) {
        const guessers = this.activeGuessers(room);
        return guessers.length > 0 && guessers.every(p => room.guessedThisRound.has(p.id));
    }

    /** Remet la manche à zéro autour du dessinateur et du mot tirés. */
    async prepareRound(room) {
        room.drawerScoreThisRound = 0;
        room.revealedIdx = [];
        room.canvasHistory = [];
        room.guessedThisRound = new Set();
        room.lastRoundEnd = null;
        room.nextRoundAt = null;
        room.roundStartScores = {};
        for (const p of room.players.values()) room.roundStartScores[p.id] = p.score;

        const wordData = await getRandomWord(room.settings.categories, Array.from(room.usedWords));
        if (!wordData) return false;
        room.currentWord = wordData;
        room.usedWords.add(wordData.word);
        room.roundStartTime = Date.now();
        return true;
    }

    roundPayload(room) {
        const drawerId = room.currentDrawerId;
        return {
            success: true,
            round: room.currentRound,
            totalRounds: room.totalRounds,
            drawerId,
            drawerName: room.players.get(drawerId)?.name,
            word: room.currentWord,
            wordMask: this.buildMask(room),
            timePerRound: room.timePerRound,
            roundStartTime: room.roundStartTime
        };
    }

    async startGame(roomCode) {
        const room = this.rooms.get(roomCode);
        if (!room) return { error: 'Salon introuvable' };
        if (room.gameState !== 'LOBBY' || room.transitioning) return { error: 'La partie est déjà lancée' };
        room.transitioning = true;
        try {
            return await this.launchGame(room);
        } finally {
            room.transitioning = false;
        }
    }

    async launchGame(room) {
        const roomCode = room.code;
        const present = this.activePlayers(room);
        if (present.length < 2) return { error: 'Minimum 2 joueurs requis' };

        room.drawOrder = this.shuffleArray(present.map(p => p.id));
        room.drawQueue = [];
        for (let i = 0; i < room.settings.roundsPerPlayer; i++) {
            room.drawQueue.push(...room.drawOrder);
        }
        room.totalRounds = room.drawQueue.length;
        room.currentRound = 1;
        room.currentDrawerId = room.drawQueue[0];
        room.usedWords = new Set();
        room.gameEndTime = null;
        room.finalPayload = null;

        if (!(await this.prepareRound(room))) {
            return { error: 'Aucun mot disponible — vérifie les catégories' };
        }
        room.gameState = 'PLAYING';
        this.touch(room);
        this.log(`Game started in room ${roomCode}. First drawer: ${room.players.get(room.currentDrawerId)?.name}`);
        return this.roundPayload(room);
    }

    submitGuess(roomCode, playerId, rawGuess) {
        const room = this.rooms.get(roomCode);
        if (!room) return { error: 'Salon introuvable' };
        if (room.gameState !== 'PLAYING') return { error: 'Partie non en cours' };

        const player = room.players.get(playerId);
        if (!player) return { error: 'Joueur introuvable' };
        if (playerId === room.currentDrawerId) return { error: 'Le dessinateur ne peut pas deviner' };
        if (room.guessedThisRound.has(playerId)) return { error: 'Déjà trouvé' };

        const guess = String(rawGuess || '').trim().slice(0, GUESS_MAX_LENGTH);
        const normalizedGuess = this.normalizeText(guess);
        if (!normalizedGuess) return { error: 'Réponse vide' };
        const normalizedWord = this.normalizeText(room.currentWord.word);

        if (normalizedGuess === normalizedWord) {
            return this.handleCorrectGuess(room, player, playerId);
        }

        // Faute de frappe : on prévient sans diffuser la proposition (elle
        // donnerait la réponse aux autres).
        const distance = this.levenshteinDistance(normalizedGuess, normalizedWord);
        const threshold = Math.max(1, Math.floor(normalizedWord.length * 0.25));
        if (distance > 0 && distance <= threshold) {
            return { success: false, closeMatch: true, message: 'Très proche ! Vérifie l\'orthographe' };
        }

        return { success: false, closeMatch: false, guess };
    }

    handleCorrectGuess(room, player, playerId) {
        room.guessedThisRound.add(playerId);

        const timeElapsed = (Date.now() - room.roundStartTime) / 1000;
        const timeRemaining = Math.max(0, room.timePerRound - timeElapsed);
        const timeRatio = timeRemaining / room.timePerRound;

        // Base 100 + jusqu'à 100 de bonus de vitesse
        const points = Math.round(room.settings.pointsForGuessing + (100 * timeRatio));
        player.score += points;
        player.wordsGuessed++;
        player.correctGuesses++;

        const drawer = room.players.get(room.currentDrawerId);
        if (drawer && room.drawerScoreThisRound < DRAWER_BONUS_CAP) {
            const drawerBonus = Math.round(room.settings.pointsForDrawer * (0.5 + 0.5 * timeRatio));
            const add = Math.min(drawerBonus, DRAWER_BONUS_CAP - room.drawerScoreThisRound);
            drawer.score += add;
            room.drawerScoreThisRound += add;
        }

        const rank = room.guessedThisRound.size;
        this.log(`${player.name} guessed correctly in room ${room.code} (rank ${rank})`);

        return {
            success: true,
            correct: true,
            points,
            rank,
            word: room.currentWord.word,
            allGuessed: this.allGuessed(room)
        };
    }

    levenshteinDistance(a, b) {
        const matrix = [];
        for (let i = 0; i <= b.length; i++) matrix[i] = [i];
        for (let j = 0; j <= a.length; j++) matrix[0][j] = j;
        for (let i = 1; i <= b.length; i++) {
            for (let j = 1; j <= a.length; j++) {
                if (b.charAt(i - 1) === a.charAt(j - 1)) {
                    matrix[i][j] = matrix[i - 1][j - 1];
                } else {
                    matrix[i][j] = Math.min(matrix[i - 1][j - 1] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j] + 1);
                }
            }
        }
        return matrix[b.length][a.length];
    }

    addStroke(roomCode, stroke) {
        const room = this.rooms.get(roomCode);
        if (!room || !stroke || typeof stroke !== 'object') return;
        if (room.canvasHistory.length >= CANVAS_HISTORY_MAX) room.canvasHistory.shift();
        room.canvasHistory.push(stroke);
    }

    clearCanvas(roomCode) {
        const room = this.rooms.get(roomCode);
        if (room) room.canvasHistory = [];
    }

    async skipWord(roomCode, playerId) {
        const room = this.rooms.get(roomCode);
        if (!room) return { error: 'Salon introuvable' };
        if (room.gameState !== 'PLAYING') return { error: 'Partie non en cours' };
        if (room.currentDrawerId !== playerId) return { error: 'Ce n\'est pas votre tour de dessiner' };

        const newWord = await getRandomWord(room.settings.categories, Array.from(room.usedWords));
        // La manche a pu se terminer pendant le tirage (await) : on ne touche à rien.
        if (room.gameState !== 'PLAYING' || room.currentDrawerId !== playerId) {
            return { error: 'La manche est terminée' };
        }
        if (!newWord) return { error: 'Aucun autre mot disponible' };

        const drawer = room.players.get(playerId);
        if (drawer) drawer.score = Math.max(0, drawer.score - SKIP_PENALTY);

        room.currentWord = newWord;
        room.usedWords.add(newWord.word);
        room.revealedIdx = [];
        room.canvasHistory = [];

        return {
            success: true,
            word: newWord,
            wordMask: this.buildMask(room),
            drawerScore: drawer ? drawer.score : 0,
            players: this.getPlayersInRoom(roomCode)
        };
    }

    endRound(roomCode, { drawerLeft = false } = {}) {
        const room = this.rooms.get(roomCode);
        if (!room) return { error: 'Salon introuvable' };
        if (room.gameState === 'ROUND_END') return { success: true, alreadyEnded: true, ...room.lastRoundEnd };
        if (room.gameState !== 'PLAYING') return { error: `Cannot end round: game is in ${room.gameState} state` };

        room.gameState = 'ROUND_END';
        const drawerId = room.currentDrawerId;
        const drawer = room.players.get(drawerId);
        if (drawer) drawer.timesDrawn++;

        const results = Array.from(room.players.values()).map(p => ({
            id: p.id,
            name: p.name,
            avatar: p.avatar,
            score: p.score,
            roundPoints: p.score - (room.roundStartScores[p.id] ?? p.score),
            guessedThisRound: room.guessedThisRound.has(p.id),
            wasDrawer: p.id === drawerId,
            disconnected: !!p.disconnected
        }));
        results.sort((a, b) => b.score - a.score);

        room.lastRoundEnd = {
            word: room.currentWord,
            results,
            guessersCount: room.guessedThisRound.size,
            guessersTotal: this.activeGuessers(room).length,
            drawerName: drawer?.name || '',
            currentRound: room.currentRound,
            totalRounds: room.totalRounds,
            isLastRound: room.currentRound >= room.totalRounds,
            drawerLeft
        };
        this.log(`Round ${room.currentRound} ended in room ${roomCode}. Word was: ${room.currentWord?.word}`);
        return { success: true, ...room.lastRoundEnd };
    }

    async nextRound(roomCode) {
        const room = this.rooms.get(roomCode);
        if (!room) return { error: 'Salon introuvable' };
        // Garde-fou : deux appels concurrents (hôte + minuteur) ne doivent pas
        // sauter une manche.
        if (room.gameState !== 'ROUND_END') return { error: 'La manche n\'est pas terminée' };
        // Le tirage du mot est asynchrone : sans verrou, un second appel passerait
        // le test d'état ci-dessus et sauterait une manche.
        if (room.transitioning) return { error: 'Manche suivante déjà en préparation' };
        room.transitioning = true;
        try {
            return await this.advanceRound(room);
        } finally {
            room.transitioning = false;
        }
    }

    async advanceRound(room) {
        const roomCode = room.code;
        room.currentRound++;
        // Saute les tours des joueurs partis ou absents : un dessinateur absent,
        // c'est une manche entière où personne ne peut rien faire.
        while (room.currentRound <= room.drawQueue.length) {
            const candidate = room.players.get(room.drawQueue[room.currentRound - 1]);
            if (candidate && !candidate.disconnected) break;
            room.drawQueue.splice(room.currentRound - 1, 1);
        }
        room.totalRounds = room.drawQueue.length;

        if (room.currentRound > room.totalRounds) return this.finishGame(room);

        room.currentDrawerId = room.drawQueue[room.currentRound - 1];
        if (!(await this.prepareRound(room))) return this.finishGame(room);
        room.gameState = 'PLAYING';
        this.touch(room);
        this.log(`Round ${room.currentRound} started in room ${roomCode}. Drawer: ${room.players.get(room.currentDrawerId)?.name}`);
        return this.roundPayload(room);
    }

    finishGame(room) {
        room.gameState = 'GAME_END';
        room.gameEndTime = Date.now();
        room.nextRoundAt = null;
        room.currentRound = Math.min(room.currentRound, room.totalRounds);
        const results = Array.from(room.players.values()).map(p => ({
            id: p.id,
            name: p.name,
            avatar: p.avatar,
            score: p.score,
            wordsGuessed: p.wordsGuessed,
            timesDrawn: p.timesDrawn,
            correctGuesses: p.correctGuesses
        })).sort((a, b) => b.score - a.score);
        room.finalPayload = { results, awards: this.calculateAwards(room.code) };
        return { gameOver: true, ...room.finalPayload };
    }

    restartGame(roomCode) {
        const room = this.rooms.get(roomCode);
        if (!room) return { error: 'Salon introuvable' };
        this.clearTimers(room);

        // Les absents ne repartent pas : ils bloqueraient le lancement et
        // recevraient des tours qu'ils ne joueraient jamais. Ils pourront revenir.
        for (const [id, p] of room.players) {
            if (p.disconnected) room.players.delete(id);
        }

        Object.assign(room, {
            gameState: 'LOBBY',
            currentRound: 0,
            currentDrawerId: null,
            currentWord: null,
            revealedIdx: [],
            canvasHistory: [],
            guessedThisRound: new Set(),
            usedWords: new Set(),
            drawerScoreThisRound: 0,
            roundStartScores: {},
            drawOrder: [...room.players.keys()],
            drawQueue: [],
            totalRounds: 0,
            lastRoundEnd: null,
            finalPayload: null,
            nextRoundAt: null,
            gameEndTime: null
        });

        for (const player of room.players.values()) {
            player.score = 0;
            player.wordsGuessed = 0;
            player.timesDrawn = 0;
            player.correctGuesses = 0;
        }
        return { success: true };
    }

    /** Retire les tours à venir d'un joueur (le tour en cours reste : il est déjà joué). */
    dropFutureTurns(room, playerId) {
        const current = room.currentRound - 1;
        room.drawQueue = (room.drawQueue || []).filter((id, idx) => id !== playerId || idx <= current);
        room.totalRounds = room.drawQueue.length;
    }

    kickPlayer(roomCode, playerId) {
        const room = this.rooms.get(roomCode);
        if (!room) return { error: 'Salon introuvable' };
        if (!room.players.has(playerId)) return { error: 'Joueur introuvable' };

        const wasDrawer = room.gameState === 'PLAYING' && room.currentDrawerId === playerId;
        room.players.delete(playerId);
        room.drawOrder = room.drawOrder.filter(id => id !== playerId);
        if (room.gameState === 'LOBBY') {
            room.drawQueue = [];
        } else {
            this.dropFutureTurns(room, playerId);
        }
        this.touch(room);
        return { success: true, wasDrawer };
    }

    /**
     * Perte d'une socket. En partie, le joueur est seulement marqué absent :
     * il garde ses points ET ses tours de dessin s'il revient (téléphone en
     * veille, wifi du bar). Ses tours sont sautés s'il est absent au moment de
     * dessiner (cf. nextRound).
     */
    removePlayer(playerId) {
        for (const [code, room] of this.rooms) {
            if (room.hostId === playerId) {
                room.hostDisconnected = true;
                return { roomCode: code, room, isHost: true };
            }
            if (room.remoteIds?.includes(playerId)) {
                room.remoteIds = room.remoteIds.filter(id => id !== playerId);
                return null;
            }
            if (!room.players.has(playerId)) continue;

            const player = room.players.get(playerId);
            if (room.gameState !== 'LOBBY') {
                player.disconnected = true;
                return {
                    roomCode: code,
                    room,
                    isHost: false,
                    type: 'disconnected',
                    player,
                    wasDrawer: room.gameState === 'PLAYING' && room.currentDrawerId === playerId
                };
            }

            room.players.delete(playerId);
            room.drawOrder = room.drawOrder.filter(id => id !== playerId);
            return { roomCode: code, room, isHost: false, type: 'left', player };
        }
        return null;
    }

    /** Draw Me expose l'objet joueur public (statistiques incluses, sans clientId). */
    describePlayer(p) {
        const { clientId: _hidden, ...pub } = p;
        return pub;
    }

    /** Variante non destructive : Draw Me mélange des tableaux qu'il réutilise. */
    shuffleArray(array) {
        const arr = [...array];
        for (let i = arr.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [arr[i], arr[j]] = [arr[j], arr[i]];
        }
        return arr;
    }

    clearTimers(room) {
        if (!room?.timers) return;
        for (const key of Object.keys(room.timers)) {
            const t = room.timers[key];
            if (Array.isArray(t)) t.forEach(clearTimeout);
            else if (t) clearTimeout(t);
        }
        room.timers = {};
    }

    onRoomDisposed(room) {
        this.clearTimers(room);
    }

    calculateAwards(roomCode) {
        const room = this.rooms.get(roomCode);
        if (!room) return [];

        const players = Array.from(room.players.values());
        const awards = [];

        const bestGuesser = players.reduce((best, p) =>
            p.correctGuesses > (best?.correctGuesses || 0) ? p : best, null);
        if (bestGuesser) {
            awards.push({
                type: 'guesser',
                title: 'Sherlock',
                icon: '🔍',
                playerId: bestGuesser.id,
                playerName: bestGuesser.name,
                avatar: bestGuesser.avatar,
                value: `${bestGuesser.correctGuesses} mots trouvés`
            });
        }

        const artistScores = players.map(p => ({
            ...p,
            artistScore: p.timesDrawn > 0 ? p.score / p.timesDrawn : 0
        }));
        const bestArtist = artistScores.reduce((best, p) =>
            p.artistScore > (best?.artistScore || 0) ? p : best, null);
        if (bestArtist && bestArtist.timesDrawn > 0) {
            awards.push({
                type: 'artist',
                title: 'Picasso',
                icon: '🎨',
                playerId: bestArtist.id,
                playerName: bestArtist.name,
                avatar: bestArtist.avatar,
                value: `${Math.round(bestArtist.artistScore)} pts/dessin`
            });
        }

        return awards;
    }
}

module.exports = new DrawGameManager();
