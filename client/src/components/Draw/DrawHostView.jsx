import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { socket } from '../../socket';
import { QRCodeSVG } from 'qrcode.react';
import confetti from 'canvas-confetti';
import { playCountdownSound, playTickSound, playSuccessSound, playFailSound, playWinnerSound } from '../../utils/audio';
import { renderStroke, renderAction, createSurface, canvasPixelRatio } from './drawEngine';
import WordMask from './WordMask';
import { CATEGORY_LABELS, sortCategories } from './categories';
import './DrawStyles.css';

// ─── Session hôte (persistance + reconnexion, pattern GeoTrackr) ───
const HOST_SESSION_KEY = 'draw-host-session';
const HOST_SESSION_TTL = 4 * 60 * 60 * 1000; // 4 h : au-delà, le serveur a probablement redémarré
const readHostSession = () => {
    try { return JSON.parse(localStorage.getItem(HOST_SESSION_KEY) || 'null'); } catch { return null; }
};
const writeHostSession = (roomCode) => {
    try { localStorage.setItem(HOST_SESSION_KEY, JSON.stringify({ roomCode, createdAt: Date.now() })); } catch { /* noop */ }
};
const clearHostSession = () => {
    try { localStorage.removeItem(HOST_SESSION_KEY); } catch { /* noop */ }
};

function DrawHostView() {
    const navigate = useNavigate();
    const [gameState, setGameState] = useState('CREATING');
    const [roomCode, setRoomCode] = useState('');
    const [players, setPlayers] = useState([]);
    const [settings, setSettings] = useState({ roundsPerPlayer: 2, timePerRound: 90, categories: ['all'] });

    const [currentRound, setCurrentRound] = useState(0);
    const [totalRounds, setTotalRounds] = useState(0);
    const [currentDrawerId, setCurrentDrawerId] = useState(null);
    const [drawerName, setDrawerName] = useState('');
    const [wordCategory, setWordCategory] = useState('');
    const [wordLength, setWordLength] = useState(0);
    const [revealedWord, setRevealedWord] = useState(null);
    const [timer, setTimer] = useState(0);
    const [, setRoundStartTime] = useState(null);
    const [guessedPlayers, setGuessedPlayers] = useState(new Set());
    const [guessFeed, setGuessFeed] = useState([]);
    const [roundResults, setRoundResults] = useState([]);
    const [finalResults, setFinalResults] = useState([]);
    const [awards, setAwards] = useState([]);
    const [nextRoundCountdown, setNextRoundCountdown] = useState(0);
    const [copied, setCopied] = useState(false);
    const [availableCategories, setAvailableCategories] = useState([]);

    const [countdownVal, setCountdownVal] = useState(0);
    const [drawerLeftWarning, setDrawerLeftWarning] = useState(false);
    const [wordMask, setWordMask] = useState('');
    const [roundDuration, setRoundDuration] = useState(90);
    const [roundEndInfo, setRoundEndInfo] = useState(null);
    const [drawerAway, setDrawerAway] = useState('');
    const nextRoundAtRef = useRef(null);
    const [kickArmed, setKickArmed] = useState(null);
    const [hostError, setHostError] = useState('');
    // Télécommande (téléphone du barman) : lien secret affiché à la demande.
    const [remoteToken, setRemoteToken] = useState('');
    const [showRemote, setShowRemote] = useState(false);
    // Serveur injoignable pendant la création : on le dit au lieu de tourner sans fin.
    const [serverDown, setServerDown] = useState(false);
    useEffect(() => {
        if (gameState !== 'CREATING') return;
        const t = setTimeout(() => setServerDown(true), 5000);
        const onConnect = () => setServerDown(false);
        const onError = () => setServerDown(true);
        socket.on('connect', onConnect);
        socket.on('connect_error', onError);
        return () => {
            clearTimeout(t);
            socket.off('connect', onConnect);
            socket.off('connect_error', onError);
        };
    }, [gameState]); // id du joueur dont l'expulsion attend confirmation

    const canvasRef = useRef(null);
    const canvasContextRef = useRef(null);
    const timerRef = useRef(null);
    const countdownRef = useRef(null);
    const strokesHistoryRef = useRef([]);
    const countdownIntervalRef = useRef(null);
    // Traits en cours reçus du dessinateur (id → stroke), rendus avant validation finale
    const liveStrokesRef = useRef(new Map());

    useEffect(() => {
        document.body.classList.add('draw-neon');
        return () => document.body.classList.remove('draw-neon');
    }, []);

    // Garde le code de salon courant accessible dans le handler `connect` (closures).
    const roomCodeRef = useRef('');
    useEffect(() => { roomCodeRef.current = roomCode; }, [roomCode]);

    useEffect(() => {
        const applyReconnect = (response) => {
            roomCodeRef.current = response.roomCode;
            setRoomCode(response.roomCode);
            if (response.settings) setSettings(prev => ({ ...prev, ...response.settings }));
            if (response.remoteToken) setRemoteToken(response.remoteToken);
            setPlayers(response.players || []);
            setCurrentRound(response.currentRound || 0);
            setTotalRounds(response.totalRounds || 0);
            writeHostSession(response.roomCode);

            if (response.timePerRound) setRoundDuration(response.timePerRound);
            setCurrentDrawerId(response.currentDrawerId);
            setDrawerName(response.drawerName || '');
            setWordCategory(response.wordCategory || '');
            setWordLength(response.wordLength || 0);
            setWordMask(response.wordMask || '');

            if (response.gameState === 'PLAYING') {
                setRoundStartTime(response.roundStartTime);
                setGuessedPlayers(new Set(response.guessedIds || []));
                strokesHistoryRef.current = response.canvasHistory || [];
                drawnStrokeIdsRef.current = new Set((response.canvasHistory || []).map(a => a.id).filter(Boolean));
                setGameState('PLAYING'); // déclenche le redraw du canvas depuis l'historique
                if (response.roundStartTime && response.timePerRound) {
                    startTimer(response.timePerRound, response.roundStartTime);
                }
            } else if (response.gameState === 'ROUND_END' && response.roundEnd) {
                applyRoundEnd({ ...response.roundEnd, nextRoundAt: response.nextRoundAt }, { silent: true });
                setGameState('ROUND_END');
            } else if (response.gameState === 'GAME_END' && response.gameOver) {
                setFinalResults(response.gameOver.results || []);
                setAwards(response.gameOver.awards || []);
                setGameState('GAME_END');
            } else {
                setGameState('LOBBY');
            }
        };

        const createFreshRoom = () => {
            socket.emit('draw-create-room', { settings }, (response) => {
                if (response.roomCode) {
                    // Nouveau salon : rien de l'ancien ne doit rester à l'écran
                    // (joueurs fantômes → « Lancer » actif mais refusé par le serveur).
                    setPlayers([]);
                    setCurrentRound(0);
                    setTotalRounds(0);
                    setFinalResults([]);
                    setAwards([]);
                    setRoundEndInfo(null);
                    if (timerRef.current) clearInterval(timerRef.current);
                    setRoomCode(response.roomCode);
                    setRemoteToken(response.remoteToken || '');
                    roomCodeRef.current = response.roomCode;
                    setGameState('LOBBY');
                    writeHostSession(response.roomCode);
                }
            });
        };

        // Reconnexion à un salon existant avec timeout de secours → fallback (nouvelle salle).
        const reconnectHost = (code, onFail) => {
            let handled = false;
            const t = setTimeout(() => { if (!handled) { handled = true; onFail(); } }, 4000);
            socket.emit('draw-host-reconnect', { roomCode: code }, (response) => {
                clearTimeout(t);
                if (handled) return;
                handled = true;
                if (response.error) onFail();
                else applyReconnect(response);
            });
        };

        // Décision au montage : session locale fraîche > nouvelle salle.
        const saved = readHostSession();
        const sessionFresh = saved && saved.roomCode && (Date.now() - (saved.createdAt || 0) < HOST_SESSION_TTL);
        if (sessionFresh) {
            reconnectHost(saved.roomCode, () => { clearHostSession(); createFreshRoom(); });
        } else {
            if (saved) clearHostSession();
            createFreshRoom();
        }

        // Charger les catégories disponibles
        socket.emit('draw-get-categories', {}, (response) => {
            if (response.categories) setAvailableCategories(sortCategories(response.categories));
        });

        // Reconnexion automatique sur coupure réseau / veille (le socket revient).
        const handleReconnect = () => {
            const code = roomCodeRef.current;
            if (!code) return; // pas encore de salle créée → rien à reconnecter
            reconnectHost(code, () => { clearHostSession(); createFreshRoom(); });
        };
        socket.on('connect', handleReconnect);

        return () => {
            socket.off('connect', handleReconnect);
            if (timerRef.current) clearInterval(timerRef.current);
            if (countdownRef.current) clearInterval(countdownRef.current);
            if (countdownIntervalRef.current) clearInterval(countdownIntervalRef.current);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const triggerRoundCountdown = () => {
        setCountdownVal(3);
        playCountdownSound();
        if (countdownIntervalRef.current) clearInterval(countdownIntervalRef.current);
        let val = 3;
        countdownIntervalRef.current = setInterval(() => {
            val--;
            if (val <= 0) {
                clearInterval(countdownIntervalRef.current);
                setCountdownVal(0);
            } else {
                setCountdownVal(val);
                playCountdownSound();
            }
        }, 1000);
    };

    const triggerConfetti = () => {
        confetti({
            particleCount: 80,
            spread: 70,
            origin: { y: 0.6 }
        });
    };

    const triggerPodiumConfetti = () => {
        playWinnerSound();
        const end = Date.now() + (5 * 1000);
        const colors = ['#8B5CF6', '#F0398B', '#22D3EE', '#4ADE80'];

        (function frame() {
            confetti({
                particleCount: 2,
                angle: 60,
                spread: 55,
                origin: { x: 0 },
                colors: colors
            });
            confetti({
                particleCount: 2,
                angle: 120,
                spread: 55,
                origin: { x: 1 },
                colors: colors
            });

            if (Date.now() < end) {
                requestAnimationFrame(frame);
            }
        }());
    };

    useEffect(() => {
        const handlePlayerJoined = (list) => setPlayers(list);
        const handlePlayerLeft = (list) => setPlayers(list);

        const handleRoundStart = (data) => {
            setGameState('PLAYING');
            setCurrentRound(data.round);
            setTotalRounds(data.totalRounds);
            setCurrentDrawerId(data.drawerId);
            setDrawerName(data.drawerName);
            setWordCategory(data.wordCategory);
            setWordLength(data.wordLength);
            setWordMask(data.wordMask || '');
            setRoundStartTime(data.roundStartTime);
            setRoundDuration(data.timePerRound);
            setTimer(data.timePerRound);
            setGuessedPlayers(new Set());
            setGuessFeed([]);
            setDrawerLeftWarning(false);
            setDrawerAway('');
            setRoundEndInfo(null);
            nextRoundAtRef.current = null;
            clearCanvas(true);

            const elapsed = Date.now() - data.roundStartTime;
            if (elapsed < 3000) {
                triggerRoundCountdown();
            }
            startTimer(data.timePerRound, data.roundStartTime);
        };
        const handleGameStarted = handleRoundStart;
        const handleNextRound = handleRoundStart;
        const handleHint = (data) => { if (data?.wordMask) setWordMask(data.wordMask); };
        const handleDrawerAway = (data) => {
            setDrawerAway(data?.drawerName || 'Le dessinateur');
            setGuessFeed(prev => [{ type: 'away', playerName: data?.drawerName, id: Date.now() + Math.random() }, ...prev]);
        };
        const handleDrawerBack = (data) => {
            setDrawerAway('');
            setGuessFeed(prev => [{ type: 'back', playerName: data?.drawerName, id: Date.now() + Math.random() }, ...prev]);
        };

        const handleStroke = (stroke) => {
            // Le trait est finalisé : on abandonne sa version "en cours"
            if (stroke && stroke.id) liveStrokesRef.current.delete(stroke.id);
            drawStroke(stroke, true);
        };
        const handleLiveStroke = (data) => applyLiveStroke(data);
        const handleClear = () => clearCanvas(true);

        const handleUndoStroke = () => {
            const removed = strokesHistoryRef.current.pop();
            if (removed?.id) drawnStrokeIdsRef.current.delete(removed.id);
            redrawAll();
        };

        const handlePlayerGuessed = (data) => {
            setGuessedPlayers(prev => new Set([...prev, data.playerId]));
            setGuessFeed(prev => [{ type: 'correct', playerName: data.playerName, rank: data.rank, points: data.points, id: Date.now() + Math.random() }, ...prev]);
            // Scores à jour → le classement live ne reste plus figé à 0
            if (data.players) setPlayers(data.players);
        };
        const handleCloseGuess = (data) => {
            setGuessFeed(prev => [{ type: 'close', playerName: data.playerName, id: Date.now() + Math.random() }, ...prev]);
        };
        const handleIncorrectGuess = (data) => {
            setGuessFeed(prev => [{ type: 'incorrect', playerName: data.playerName, guess: data.guess, id: Date.now() + Math.random() }, ...prev]);
        };

        const handleRoundEnded = (data) => {
            if (timerRef.current) clearInterval(timerRef.current);
            applyRoundEnd(data);
            setGameState('ROUND_END');
        };

        const handleGameOver = (data) => {
            setGameState('GAME_END');
            setFinalResults(data.results);
            setAwards(data.awards || []);
            if (timerRef.current) clearInterval(timerRef.current);
            if (countdownRef.current) clearInterval(countdownRef.current);
            triggerPodiumConfetti();
        };

        const handleWordSkipped = (data) => {
            setWordCategory(data.wordCategory);
            setWordLength(data.wordLength);
            setWordMask(data.wordMask || '');
            clearCanvas(true);
            if (data.players) setPlayers(data.players);
            if (data.drawerName) {
                setGuessFeed(prev => [{
                    type: 'skip',
                    playerName: data.drawerName,
                    penalty: data.penalty || 40,
                    id: Date.now() + Math.random()
                }, ...prev]);
            }
        };
        // Réglages changés depuis la télécommande : on aligne l'écran.
        // N'écrase l'état que si une valeur diffère, sinon l'écho relancerait l'envoi.
        const handleSettingsUpdated = (data) => {
            if (!data) return;
            setSettings(prev => {
                const next = {
                    roundsPerPlayer: data.roundsPerPlayer ?? prev.roundsPerPlayer,
                    timePerRound: data.timePerRound ?? prev.timePerRound,
                    categories: Array.isArray(data.categories) && data.categories.length ? data.categories : prev.categories,
                };
                return JSON.stringify(next) === JSON.stringify(prev) ? prev : next;
            });
        };
        const handleGameRestarted = () => {
            setGameState('LOBBY');
            setCurrentRound(0);
            setGuessedPlayers(new Set());
            setGuessFeed([]);
            setRoundEndInfo(null);
            setFinalResults([]);
            setAwards([]);
        };

        socket.on('draw-player-joined', handlePlayerJoined);
        socket.on('draw-player-left', handlePlayerLeft);
        socket.on('draw-game-started', handleGameStarted);
        socket.on('draw-next-round', handleNextRound);
        socket.on('draw-stroke', handleStroke);
        socket.on('draw-stroke-live', handleLiveStroke);
        socket.on('draw-clear', handleClear);
        socket.on('draw-undo-stroke', handleUndoStroke);
        socket.on('draw-player-guessed', handlePlayerGuessed);
        socket.on('draw-close-guess', handleCloseGuess);
        socket.on('draw-incorrect-guess', handleIncorrectGuess);
        socket.on('draw-hint', handleHint);
        socket.on('draw-drawer-away', handleDrawerAway);
        socket.on('draw-drawer-back', handleDrawerBack);
        socket.on('draw-round-ended', handleRoundEnded);
        socket.on('draw-game-over', handleGameOver);
        socket.on('draw-word-skipped', handleWordSkipped);
        socket.on('draw-game-restarted', handleGameRestarted);
        socket.on('draw-settings-updated', handleSettingsUpdated);

        return () => {
            socket.off('draw-player-joined', handlePlayerJoined);
            socket.off('draw-player-left', handlePlayerLeft);
            socket.off('draw-game-started', handleGameStarted);
            socket.off('draw-next-round', handleNextRound);
            socket.off('draw-stroke', handleStroke);
            socket.off('draw-stroke-live', handleLiveStroke);
            socket.off('draw-clear', handleClear);
            socket.off('draw-undo-stroke', handleUndoStroke);
            socket.off('draw-player-guessed', handlePlayerGuessed);
            socket.off('draw-close-guess', handleCloseGuess);
            socket.off('draw-incorrect-guess', handleIncorrectGuess);
            socket.off('draw-hint', handleHint);
            socket.off('draw-drawer-away', handleDrawerAway);
            socket.off('draw-drawer-back', handleDrawerBack);
            socket.off('draw-round-ended', handleRoundEnded);
            socket.off('draw-game-over', handleGameOver);
            socket.off('draw-word-skipped', handleWordSkipped);
            socket.off('draw-game-restarted', handleGameRestarted);
            socket.off('draw-settings-updated', handleSettingsUpdated);
        };
    }, [roomCode]);

    // Échap ferme la fenêtre du QR de télécommande
    useEffect(() => {
        if (!showRemote) return;
        const onKey = (e) => { if (e.key === 'Escape') setShowRemote(false); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [showRemote]);

    // Réglages modifiés sur la TV → serveur (la télécommande reste synchronisée).
    const settingsKey = JSON.stringify(settings);
    useEffect(() => {
        if (gameState !== 'LOBBY' || !roomCode) return;
        socket.emit('draw-update-settings', { roomCode, settings });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [settingsKey, gameState, roomCode]);

    // Fin de manche : le serveur fixe l'heure de la manche suivante, on l'affiche.
    const applyRoundEnd = (data, { silent = false } = {}) => {
        setRevealedWord(data.word);
        setRoundResults(data.results || []);
        setRoundEndInfo(data);
        setDrawerAway('');
        nextRoundAtRef.current = data.nextRoundAt || null;
        setNextRoundCountdown(data.nextRoundAt ? Math.max(0, Math.ceil((data.nextRoundAt - Date.now()) / 1000)) : 0);

        if (Array.isArray(data.results)) {
            setPlayers(prev => prev.map(pl => {
                const r = data.results.find(x => x.id === pl.id);
                return r ? { ...pl, score: r.score } : pl;
            }));
        }

        setDrawerLeftWarning(!!data.drawerLeft);
        if (silent) return;
        if (data.drawerLeft) {
            playFailSound();
        } else if ((data.results || []).some(p => !p.wasDrawer && p.guessedThisRound)) {
            playSuccessSound();
            triggerConfetti();
        } else {
            playFailSound();
        }
    };

    useEffect(() => {
        if (gameState !== 'ROUND_END') return;
        const id = setInterval(() => {
            const at = nextRoundAtRef.current;
            setNextRoundCountdown(at ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : 0);
        }, 250);
        return () => clearInterval(id);
    }, [gameState]);

    useEffect(() => {
        if (!canvasRef.current || gameState !== 'PLAYING') return;
        const canvas = canvasRef.current;

        const initCanvas = (cssW, cssH) => {
            if (cssW < 10 || cssH < 10) return false;
            const dpr = canvasPixelRatio();
            const w = Math.round(cssW * dpr), h = Math.round(cssH * dpr);
            if (canvasContextRef.current && canvas.width === w && canvas.height === h) return false;
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            ctx.fillStyle = 'white';
            ctx.fillRect(0, 0, w, h);
            canvasContextRef.current = ctx;
            // La surface de base suit la taille du canvas visible ; l'appelant
            // rejoue l'historique dessus juste après (redrawAll).
            baseRef.current = createSurface(canvas.width, canvas.height);
            return true;
        };

        const ro = new ResizeObserver(entries => {
            for (const e of entries) {
                if (initCanvas(e.contentRect.width, e.contentRect.height)) redrawAll();
            }
        });
        ro.observe(canvas);

        // Fallback : forcer après un cycle de layout
        requestAnimationFrame(() => {
            const r = canvas.getBoundingClientRect();
            initCanvas(r.width, r.height);
            redrawAll();
        });

        return () => {
            ro.disconnect();
            // Le canvas est démonté hors PLAYING : on repartira d'un contexte neuf.
            canvasContextRef.current = null;
        };
    }, [gameState]);

    const startTimer = (duration, startTime) => {
        if (timerRef.current) clearInterval(timerRef.current);
        let lastLoggedTick = -1;
        const update = () => {
            const elapsed = (Date.now() - startTime) / 1000;
            const remaining = Math.max(0, duration - elapsed);
            const ceilRemaining = Math.ceil(remaining);
            setTimer(ceilRemaining);
            
            if (ceilRemaining <= 10 && ceilRemaining > 0 && ceilRemaining !== lastLoggedTick) {
                lastLoggedTick = ceilRemaining;
                playTickSound();
            }

            if (remaining <= 0) clearInterval(timerRef.current);
        };
        update();
        timerRef.current = setInterval(update, 1000);
    };

    const drawnStrokeIdsRef = useRef(new Set());

    // ─── Pipeline de rendu ────────────────────────────────────────────
    // Deux surfaces : `base` (hors écran) porte les traits validés et les coups de
    // pot ; le canvas visible est recomposé à partir d'elle, plus les traits en
    // cours. Un trait en cours est ainsi toujours redessiné d'une seule passe sur
    // une surface vierge — sinon le halo du néon s'accumulerait à chaque fragment
    // reçu et l'écran de l'hôte divergerait de celui du dessinateur.
    const baseRef = useRef(null);
    const composeFrameRef = useRef(null);

    const compose = () => {
        composeFrameRef.current = null;
        const ctx = canvasContextRef.current;
        const canvas = canvasRef.current;
        const base = baseRef.current;
        if (!ctx || !canvas || !base) return;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(base.canvas, 0, 0);
        liveStrokesRef.current.forEach(s => renderStroke(ctx, s));
    };

    // Au plus une recomposition par frame : les fragments de trait arrivent
    // nettement plus vite que ça.
    const scheduleCompose = () => {
        if (composeFrameRef.current) return;
        composeFrameRef.current = requestAnimationFrame(compose);
    };

    // Rejoue tout l'historique sur la surface de base (démarrage, redimensionnement,
    // annulation). Les remplissages en dépendent : ils doivent revoir les traits qui
    // les bornaient, dans le même ordre.
    const rebuildBase = () => {
        const base = baseRef.current;
        if (!base) return;
        base.ctx.fillStyle = 'white';
        base.ctx.fillRect(0, 0, base.canvas.width, base.canvas.height);
        strokesHistoryRef.current.forEach(a => renderAction(base.ctx, a));
    };

    // Valide une action (trait ou remplissage) : elle passe dans la surface de base.
    const drawStroke = (action, saveToHistory = true) => {
        if (!action) return;
        if (saveToHistory) {
            const actionId = action.id || (action.points && action.points.length > 0 ? `${action.points.length}_${action.points[0].x}_${action.points[0].y}` : null);
            if (actionId) {
                if (drawnStrokeIdsRef.current.has(actionId)) return;
                drawnStrokeIdsRef.current.add(actionId);
            }
            strokesHistoryRef.current.push(action);
        }
        if (action.id) liveStrokesRef.current.delete(action.id);
        // Canvas pas encore dimensionné (historique reçu à la reconnexion, avant
        // le premier layout) : l'action est déjà dans l'historique, redrawAll la
        // rejouera dès l'initialisation.
        if (!baseRef.current) return;
        renderAction(baseRef.current.ctx, action);
        scheduleCompose();
    };

    // Trait en cours du dessinateur : on accumule les points reçus, la
    // recomposition se charge de l'afficher.
    const applyLiveStroke = (data) => {
        if (!data || !data.id || !Array.isArray(data.points) || data.points.length === 0) return;
        if (drawnStrokeIdsRef.current.has(data.id)) return; // trait déjà finalisé
        const existing = liveStrokesRef.current.get(data.id);
        const stroke = existing || { id: data.id, color: data.color, size: data.size, brush: data.brush, points: [] };
        stroke.points.push(...data.points);
        if (!existing) liveStrokesRef.current.set(data.id, stroke);
        scheduleCompose();
    };

    const redrawAll = () => {
        rebuildBase();
        scheduleCompose();
    };

    const clearCanvas = (clearHistory = true) => {
        if (clearHistory) {
            strokesHistoryRef.current = [];
            drawnStrokeIdsRef.current.clear();
            liveStrokesRef.current.clear();
        }
        rebuildBase();
        scheduleCompose();
    };

    const startGame = () => {
        if (players.filter(p => !p.disconnected).length < 2) return;
        setHostError('');
        socket.emit('draw-start-game', { roomCode, settings }, (response) => {
            if (response?.error) {
                console.error('[DRAW] Start game error:', response.error);
                setHostError(response.error);
            }
        });
    };

    const endRound = () => socket.emit('draw-end-round', { roomCode }, (r) => { if (r?.error) console.error(r.error); });
    const nextRound = () => socket.emit('draw-next-round', { roomCode }, (r) => { if (r?.error) console.error(r.error); });
    const restartGame = () => socket.emit('draw-restart-game', { roomCode }, (r) => {
        if (r?.success) {
            setGameState('LOBBY');
            if (r.players) setPlayers(r.players);
        }
    });

    // Expulsion en deux temps : un clic arme, le second confirme.
    const kickPlayer = (playerId) => {
        if (kickArmed !== playerId) {
            setKickArmed(playerId);
            setTimeout(() => setKickArmed(k => (k === playerId ? null : k)), 3000);
            return;
        }
        setKickArmed(null);
        socket.emit('draw-kick-player', { roomCode, playerId }, () => {});
    };


    const toggleCategory = (key) => {
        setSettings(s => {
            // Thèmes disparus de la base (ex. thèmes retirés) : ignorés
            const current = s.categories.filter(c => c !== 'all' && (!availableCategories.length || availableCategories.includes(c)));
            if (current.includes(key)) {
                const next = current.filter(c => c !== key);
                return { ...s, categories: next.length === 0 ? ['all'] : next };
            }
            return { ...s, categories: [...current, key] };
        });
    };

    const getSortedPlayers = () => [...players].sort((a, b) => b.score - a.score);
    const timerPct = roundDuration > 0 ? (timer / roundDuration) * 100 : 0;
    const timerClass = timer <= 10 ? 'timer-danger' : timer <= 30 ? 'timer-warning' : '';
    const timerFill = timer <= 10 ? 'dr-timer-low' : timer <= 30 ? 'dr-timer-mid' : 'dr-timer-ok';

    const copyCode = () => {
        navigator.clipboard?.writeText(roomCode).catch(() => {});
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
    };

    const joinUrl = `${window.location.origin}/draw/play/${roomCode}`;
    const remoteUrl = remoteToken ? `${window.location.origin}/draw/remote/${roomCode}?t=${encodeURIComponent(remoteToken)}` : '';

    // ── CREATING ──────────────────────────────────────────────────────
    if (gameState === 'CREATING') {
        return (
            <div className="dr-app min-h-dvh flex items-center justify-center overflow-hidden">
                <span className="dr-orb dr-orb-v" /><span className="dr-orb dr-orb-m" />
                <div className="text-center flex flex-col items-center gap-4">
                    <div className="dr-logo text-3xl">
                        <span className="dr-logo-mark w-12 h-12"><span className="material-symbols-outlined text-2xl">stylus_note</span></span>
                        DRAW <span className="accent dr-grad-text">ME</span>
                    </div>
                    <div className="flex items-center gap-2 dr-eyebrow">
                        <span className="material-symbols-outlined text-base animate-spin" style={{ animationDuration: '1.5s' }}>progress_activity</span>
                        {serverDown ? 'Connexion au serveur…' : 'Création du salon…'}
                    </div>
                    {serverDown && (
                        <div className="dr-card-2 p-4 max-w-sm flex flex-col items-center gap-3 dr-pop"
                            style={{ borderColor: 'rgba(251,85,112,0.45)', background: 'rgba(251,85,112,0.08)' }}>
                            <p className="text-sm text-[color:var(--dr-text)]">
                                Le serveur de jeu ne répond pas. Vérifie qu'il est démarré ; la connexion reprendra toute seule dès qu'il sera là.
                            </p>
                            <button onClick={() => window.location.reload()} className="dr-btn dr-btn-ghost text-xs py-2 px-4">
                                <span className="material-symbols-outlined text-base">refresh</span> Réessayer
                            </button>
                        </div>
                    )}
                </div>
            </div>
        );
    }

    // ── LOBBY ─────────────────────────────────────────────────────────
    // Écran TV : tout tient dans la hauteur de l'écran (pas de défilement).
    // Les tailles suivent la hauteur (vh) pour rester lisibles de loin sur une TV 1080p.
    if (gameState === 'LOBBY') {
        // « Tous » aussi quand aucun thème choisi n'existe encore (le serveur tire alors dans tous)
        const allThemes = settings.categories.includes('all')
            || (availableCategories.length > 0 && !settings.categories.some(c => availableCategories.includes(c)));
        const totalRounds = players.length * settings.roundsPerPlayer;
        const estMinutes = Math.max(1, Math.ceil(totalRounds * (settings.timePerRound + 12) / 60));
        const canStart = players.length >= 2;
        const host = window.location.host;
        return (
            <div className="dr-app dr-lobby min-h-dvh md:h-dvh flex flex-col overflow-y-auto md:overflow-hidden">
                <span className="dr-orb dr-orb-v" /><span className="dr-orb dr-orb-m" />

                {/* En-tête */}
                <header className="flex items-center justify-between shrink-0">
                    <button onClick={() => { clearHostSession(); navigate('/draw'); }} className="dr-btn dr-btn-ghost py-2 px-3 text-xs">
                        <span className="material-symbols-outlined text-base">arrow_back</span> Retour
                    </button>
                    <div className="dr-logo dr-lobby-logo">
                        <span className="dr-logo-mark"><span className="material-symbols-outlined">stylus_note</span></span>
                        DRAW <span className="accent">ME</span>
                    </div>
                    <div className="flex items-center gap-2">
                        <div className="dr-lobby-count" aria-live="polite">
                            <span className={`dr-live-dot ${players.length > 0 ? 'on' : ''}`} />
                            {players.length} {players.length > 1 ? 'joueurs' : 'joueur'}
                        </div>
                        {remoteUrl && (
                            <button onClick={() => setShowRemote(true)} className="dr-btn dr-btn-ghost py-2 px-3 text-xs" title="Piloter la partie depuis un téléphone">
                                <span className="material-symbols-outlined text-base">settings_remote</span>
                                <span className="hidden sm:inline">Télécommande</span>
                            </button>
                        )}
                    </div>
                </header>

                {showRemote && remoteUrl && (
                    <div className="dr-modal-backdrop" onClick={() => setShowRemote(false)} role="presentation">
                        <div className="dr-modal dr-pop" role="dialog" aria-modal="true" aria-labelledby="dr-remote-title" onClick={e => e.stopPropagation()}>
                            <h2 id="dr-remote-title" className="dr-h dr-panel-title">Télécommande</h2>
                            <p className="text-sm text-[color:var(--dr-muted)] max-w-[34ch]">
                                Scanne avec le téléphone de l'animateur pour régler et lancer la partie sans toucher la TV.
                            </p>
                            <div className="dr-qr" style={{ width: 'min(100%, 40vh)' }}>
                                <QRCodeSVG value={remoteUrl} size={512} bgColor="#ffffff" fgColor="#08080F" style={{ width: '100%', height: '100%' }} />
                            </div>
                            <p className="text-xs text-[color:var(--dr-dim)] flex items-center gap-1.5">
                                <span className="material-symbols-outlined text-sm">lock</span>
                                Ne le laisse pas affiché : ce QR donne le contrôle de la partie.
                            </p>
                            <button autoFocus onClick={() => setShowRemote(false)} className="dr-btn dr-btn-ghost w-full">Fermer</button>
                        </div>
                    </div>
                )}

                <main className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-[minmax(0,0.85fr)_minmax(0,1.3fr)] dr-lobby-gap">
                    {/* Rejoindre : QR + code, lisibles depuis le fond du bar */}
                    <section className="dr-card dr-join flex flex-col items-center justify-center text-center min-h-0">
                        <h1 className="dr-h dr-join-title">Scanne pour jouer</h1>
                        <div className="dr-qr">
                            <QRCodeSVG value={joinUrl} size={512} bgColor="#ffffff" fgColor="#08080F" style={{ width: '100%', height: '100%' }} />
                        </div>
                        <p className="dr-join-or">ou va sur <span className="dr-mono text-[color:var(--dr-text)]">{host}</span> avec le code</p>
                        <button onClick={copyCode} className="dr-code" title="Copier le code" aria-label={`Code du salon ${roomCode}, cliquer pour copier`}>
                            {roomCode.split('').map((c, i) => <span key={i} className="dr-code-cell dr-mono">{c}</span>)}
                        </button>
                        <span className={`dr-copied ${copied ? 'show' : ''}`} aria-live="polite">
                            <span className="material-symbols-outlined text-sm">check</span> Code copié
                        </span>
                    </section>

                    <div className="flex flex-col min-h-0 dr-lobby-gap">
                        {/* Joueurs */}
                        <section className="dr-card flex-1 min-h-[220px] md:min-h-0 flex flex-col dr-panel">
                            <div className="flex items-baseline justify-between shrink-0 mb-3">
                                <h2 className="dr-h dr-panel-title">Les artistes</h2>
                                <span className="text-sm text-[color:var(--dr-muted)]">
                                    {canStart ? 'Prêts à dessiner' : `Encore ${2 - players.length} pour lancer`}
                                </span>
                            </div>
                            {players.length === 0 ? (
                                <ol className="dr-steps flex-1 min-h-0">
                                    <li><span className="dr-step-n">1</span>Scanne le QR code avec ton téléphone</li>
                                    <li><span className="dr-step-n">2</span>Choisis ton pseudo et ton avatar</li>
                                    <li><span className="dr-step-n">3</span>Chacun dessine à son tour, les autres devinent</li>
                                </ol>
                            ) : (
                                <ul className="dr-scroll dr-roster flex-1 min-h-0 overflow-y-auto">
                                    {players.map((p, i) => (
                                        <li key={p.id} className="dr-roster-item group dr-pop" style={{ animationDelay: `${Math.min(i, 8) * 40}ms` }}>
                                            <div className="dr-ava dr-roster-ava">
                                                {p.avatar?.startsWith('/') ? (
                                                    <img src={p.avatar} alt="" className="w-full h-full object-cover" />
                                                ) : (
                                                    <span className="dr-roster-emoji">{p.avatar || '👤'}</span>
                                                )}
                                            </div>
                                            <span className="dr-roster-name">{p.name}</span>
                                            <button
                                                onClick={() => kickPlayer(p.id)}
                                                className={`dr-kick ${kickArmed === p.id ? 'armed' : ''}`}
                                                aria-label={`Retirer ${p.name}`}
                                                title={`Retirer ${p.name}`}
                                            >
                                                {kickArmed === p.id ? 'Retirer ?' : <span className="material-symbols-outlined text-sm">close</span>}
                                            </button>
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </section>

                        {/* Réglages */}
                        <section className="dr-card shrink-0 dr-panel flex flex-col gap-4">
                            <div className="flex flex-wrap items-center gap-x-8 gap-y-3">
                                <div className="dr-setting">
                                    <span className="dr-label">Manches par joueur</span>
                                    <div className="dr-stepper">
                                        <button onClick={() => setSettings(s => ({ ...s, roundsPerPlayer: Math.max(1, s.roundsPerPlayer - 1) }))}
                                            disabled={settings.roundsPerPlayer <= 1} aria-label="Moins de manches">−</button>
                                        <output className="dr-mono">{settings.roundsPerPlayer}</output>
                                        <button onClick={() => setSettings(s => ({ ...s, roundsPerPlayer: Math.min(5, s.roundsPerPlayer + 1) }))}
                                            disabled={settings.roundsPerPlayer >= 5} aria-label="Plus de manches">+</button>
                                    </div>
                                </div>
                                <div className="dr-setting">
                                    <span className="dr-label">Temps pour dessiner</span>
                                    <div className="dr-stepper">
                                        <button onClick={() => setSettings(s => ({ ...s, timePerRound: Math.max(30, s.timePerRound - 15) }))}
                                            disabled={settings.timePerRound <= 30} aria-label="Moins de temps">−</button>
                                        <output className="dr-mono">{settings.timePerRound}s</output>
                                        <button onClick={() => setSettings(s => ({ ...s, timePerRound: Math.min(180, s.timePerRound + 15) }))}
                                            disabled={settings.timePerRound >= 180} aria-label="Plus de temps">+</button>
                                    </div>
                                </div>
                            </div>

                            {availableCategories.length > 0 && (
                                <div className="flex flex-col gap-2 min-w-0">
                                    <span className="dr-label">Thèmes des mots</span>
                                    <div className="flex flex-wrap gap-1.5">
                                        <button
                                            onClick={() => setSettings(s => ({ ...s, categories: ['all'] }))}
                                            className={`dr-pill ${allThemes ? 'dr-pill-active' : ''}`}
                                            aria-pressed={allThemes}
                                        >
                                            🎲 Tous
                                        </button>
                                        {availableCategories.map(key => {
                                            const isActive = !allThemes && settings.categories.includes(key);
                                            return (
                                                <button
                                                    key={key}
                                                    onClick={() => toggleCategory(key)}
                                                    className={`dr-pill ${isActive ? 'dr-pill-active' : ''}`}
                                                    aria-pressed={isActive}
                                                >
                                                    {CATEGORY_LABELS[key] || key}
                                                </button>
                                            );
                                        })}
                                    </div>
                                </div>
                            )}
                        </section>
                    </div>
                </main>

                {/* Action */}
                <footer className="shrink-0 flex flex-col gap-2">
                    {hostError && (
                        <div className="dr-alert dr-pop" role="alert">{hostError}</div>
                    )}
                    <button onClick={startGame} disabled={!canStart} className="dr-btn dr-btn-primary dr-start">
                        <span className="material-symbols-outlined">play_arrow</span>
                        {canStart ? 'Lancer la partie' : 'En attente de 2 joueurs minimum'}
                        {canStart && (
                            <span className="dr-start-meta">{totalRounds} manches · ~{estMinutes} min</span>
                        )}
                    </button>
                </footer>
            </div>
        );
    }

    // ── PLAYING ───────────────────────────────────────────────────────
    if (gameState === 'PLAYING') {
        const guessersCount = guessedPlayers.size;
        const nonDrawers = players.filter(p => p.id !== currentDrawerId && (!p.disconnected || guessedPlayers.has(p.id))).length;

        const drawer = players.find(p => p.id === currentDrawerId);
        return (
            <div className="dr-app h-dvh flex flex-col overflow-hidden relative">
                {countdownVal > 0 && (
                    <div className="absolute inset-0 z-50 flex items-center justify-center bg-[#08080F]/80 backdrop-blur-md">
                        <div key={countdownVal} className="dr-countdown text-[9rem] leading-none">{countdownVal}</div>
                    </div>
                )}

                {/* En-tête : manche, mot masqué, chrono — lisibles de loin */}
                <header className="dr-tv-head shrink-0">
                    <div className="flex items-center gap-3 min-w-0">
                        <span className="dr-logo-mark dr-tv-mark"><span className="material-symbols-outlined">stylus_note</span></span>
                        <div className="flex flex-col leading-tight min-w-0">
                            <span className="dr-tv-kicker">Manche</span>
                            <span className="dr-mono dr-tv-round">{currentRound}<span className="text-[color:var(--dr-dim)]">/{totalRounds}</span></span>
                        </div>
                    </div>

                    {/* Mot masqué : les indices se dévoilent au fil du chrono */}
                    <div className="flex flex-col items-center gap-2 min-w-0">
                        <WordMask mask={wordMask || '_'.repeat(wordLength)} size="tv" />
                        {wordCategory && <span className="dr-tv-category">{wordCategory}</span>}
                    </div>

                    <div className="flex items-center justify-end gap-4">
                        <div className={`dr-tv-timer ${timerClass}`}>
                            <span className="dr-mono">{timer}</span>
                            <div className="dr-timer-track w-full" style={{ height: 6 }}>
                                <div className={`dr-timer-fill ${timerFill}`} style={{ width: `${timerPct}%` }} />
                            </div>
                        </div>
                        <button onClick={endRound} className="dr-btn dr-btn-ghost py-2 px-3 text-xs" title="Révéler le mot et terminer la manche">
                            <span className="material-symbols-outlined text-base">stop_circle</span>
                            <span className="hidden lg:inline">Terminer</span>
                        </button>
                    </div>
                </header>

                {/* Corps */}
                <div className="flex flex-1 min-h-0 dr-tv-body">
                    {/* Dessin */}
                    <div className="flex-1 flex flex-col min-w-0 dr-tv-gap">
                        <div className="dr-tv-drawer">
                            <div className="dr-ava dr-tv-drawer-ava">
                                {drawer?.avatar?.startsWith('/') ? (
                                    <img src={drawer.avatar} alt="" className="w-full h-full object-cover" />
                                ) : (
                                    <span>{drawer?.avatar || '🎨'}</span>
                                )}
                            </div>
                            <span className="min-w-0 truncate">
                                <strong className="text-[color:var(--dr-text)]">{drawerName}</strong> dessine
                            </span>
                            {drawerAway && (
                                <span className="dr-tv-chip" style={{ color: 'var(--dr-amber)', background: 'rgba(251,191,36,0.12)' }}>
                                    <span className="material-symbols-outlined text-base animate-spin" style={{ animationDuration: '2s' }}>progress_activity</span>
                                    Connexion perdue, on l'attend
                                </span>
                            )}
                            <span className="dr-tv-chip ml-auto" style={{ color: 'var(--dr-lime)', background: 'rgba(74,222,128,0.12)' }}>
                                <span className="material-symbols-outlined text-base" style={{ fontVariationSettings: "'FILL' 1" }}>check_circle</span>
                                <span className="dr-mono">{guessersCount}/{nonDrawers}</span> ont trouvé
                            </span>
                        </div>
                        <div className="dr-canvas-area flex-1 min-h-0 flex items-center justify-center relative">
                            <div className="canvas-container-4-3">
                                <canvas ref={canvasRef} className="draw-canvas" />
                            </div>
                        </div>
                    </div>

                    {/* Colonne : classement + réponses */}
                    <aside className="dr-tv-side flex flex-col min-h-0 dr-tv-gap">
                        <section className="dr-card dr-tv-panel flex flex-col min-h-0" style={{ flex: '1 1 55%' }}>
                            <h3 className="dr-tv-panel-title">Classement</h3>
                            <ol className="dr-scroll flex flex-col gap-1 overflow-y-auto min-h-0">
                                {getSortedPlayers().map((p, i) => {
                                    const isDrawing = p.id === currentDrawerId;
                                    const found = guessedPlayers.has(p.id);
                                    return (
                                        <li key={p.id} className={`dr-rank-row ${isDrawing ? 'is-drawing' : found ? 'is-found' : ''} ${p.disconnected ? 'opacity-40' : ''}`}
                                            title={p.disconnected ? 'Déconnecté' : undefined}>
                                            <span className="dr-mono dr-rank-n">{i + 1}</span>
                                            <div className="dr-ava dr-rank-ava">
                                                {p.avatar?.startsWith('/') ? (
                                                    <img src={p.avatar} alt="" className="w-full h-full object-cover" />
                                                ) : (
                                                    <span>{p.avatar || '👤'}</span>
                                                )}
                                            </div>
                                            <span className="flex-1 truncate dr-rank-name">{p.name}</span>
                                            <span className="material-symbols-outlined dr-rank-state" style={{ fontVariationSettings: found ? "'FILL' 1" : undefined }}
                                                aria-label={p.disconnected ? 'Déconnecté' : isDrawing ? 'Dessine' : found ? 'A trouvé' : 'Cherche'}>
                                                {p.disconnected ? 'wifi_off' : isDrawing ? 'stylus_note' : found ? 'check_circle' : ''}
                                            </span>
                                            <span className="dr-mono dr-rank-score">{p.score}</span>
                                        </li>
                                    );
                                })}
                            </ol>
                        </section>

                        <section className="dr-card dr-tv-panel flex flex-col min-h-0" style={{ flex: '1 1 45%' }}>
                            <h3 className="dr-tv-panel-title">Réponses</h3>
                            <div className="dr-scroll flex flex-col gap-1 overflow-y-auto flex-1 min-h-0" aria-live="polite">
                                {guessFeed.slice(0, 20).map(g => (
                                    <div key={g.id} className={`dr-feed-row dr-slide-in is-${g.type || 'guess'}`}>
                                        {g.type === 'correct'
                                            ? <><strong>{g.playerName}</strong> a trouvé ! <span className="dr-mono ml-auto">+{g.points}</span></>
                                            : g.type === 'close'
                                                ? <><strong>{g.playerName}</strong> brûle…</>
                                                : g.type === 'skip'
                                                    ? <><strong>{g.playerName}</strong> a changé de mot <span className="dr-mono ml-auto">-{g.penalty}</span></>
                                                : g.type === 'away'
                                                    ? <><strong>{g.playerName}</strong> a perdu la connexion</>
                                                : g.type === 'back'
                                                    ? <><strong>{g.playerName}</strong> est de retour</>
                                                    : <><strong>{g.playerName}</strong><span className="truncate">{g.guess}</span></>
                                        }
                                    </div>
                                ))}
                                {guessFeed.length === 0 && (
                                    <p className="text-sm text-[color:var(--dr-dim)] text-center py-3">Les propositions s'affichent ici</p>
                                )}
                            </div>
                        </section>
                    </aside>
                </div>
            </div>
        );
    }

    // ── ROUND END ─────────────────────────────────────────────────────
    // Deux colonnes sur la TV : le mot + le décompte à gauche, les résultats à droite.
    if (gameState === 'ROUND_END') {
        const isLast = roundEndInfo?.isLastRound;
        return (
            <div className="dr-app dr-lobby min-h-dvh md:h-dvh flex flex-col overflow-y-auto md:overflow-hidden">
                <span className="dr-orb dr-orb-v" /><span className="dr-orb dr-orb-m" />
                <main className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] dr-lobby-gap">
                    <section className="flex flex-col items-center justify-center text-center gap-[clamp(12px,3vh,36px)] dr-fade-up min-h-0">
                        {drawerLeftWarning && (
                            <div className="dr-alert flex items-center gap-2">
                                <span className="material-symbols-outlined">warning</span>
                                Le dessinateur s'est déconnecté, on passe au suivant
                            </div>
                        )}
                        <p className="dr-tv-kicker">Manche {roundEndInfo?.currentRound || currentRound}/{roundEndInfo?.totalRounds || totalRounds} · le mot était</p>
                        <h2 className="dr-h dr-reveal-word break-words">{revealedWord?.word}</h2>
                        <div className="flex items-center justify-center gap-2 flex-wrap">
                            {revealedWord?.category && <span className="dr-tv-category">{revealedWord.category}</span>}
                            {roundEndInfo && !roundEndInfo.drawerLeft && (
                                <span className="dr-tv-chip" style={roundEndInfo.guessersCount > 0
                                    ? { color: 'var(--dr-lime)', background: 'rgba(74,222,128,0.12)' }
                                    : { color: 'var(--dr-red)', background: 'rgba(251,85,112,0.12)' }}>
                                    {roundEndInfo.guessersCount > 0
                                        ? `${roundEndInfo.guessersCount}/${Math.max(roundEndInfo.guessersCount, roundEndInfo.guessersTotal || 0)} ont trouvé`
                                        : "Personne n'a trouvé"}
                                </span>
                            )}
                        </div>
                        <div className="flex flex-col items-center gap-3 mt-[clamp(8px,3vh,40px)]">
                            <div className="flex items-baseline gap-3">
                                <span className="dr-label">{isLast ? 'Podium dans' : 'Manche suivante dans'}</span>
                                <span className="dr-mono dr-next-count">{nextRoundCountdown}</span>
                            </div>
                            <button onClick={nextRound} className="dr-btn dr-btn-ghost text-sm py-2.5 px-5">
                                <span className="material-symbols-outlined text-base">skip_next</span> {isLast ? 'Voir le podium' : 'Passer maintenant'}
                            </button>
                        </div>
                    </section>

                    <section className="dr-card dr-tv-panel flex flex-col min-h-0">
                        <h3 className="dr-tv-panel-title">Points de la manche</h3>
                        <ol className="dr-scroll flex flex-col gap-1 overflow-y-auto min-h-0">
                            {roundResults.map((p, i) => (
                                <li key={p.id} className={`dr-rank-row dr-slide-in ${p.wasDrawer ? 'is-drawing' : p.guessedThisRound ? 'is-found' : ''}`}
                                    style={{ animationDelay: `${Math.min(i, 10) * 40}ms` }}>
                                    <span className="dr-mono dr-rank-n">{i + 1}</span>
                                    <div className="dr-ava dr-rank-ava">
                                        {p.avatar?.startsWith('/') ? (
                                            <img src={p.avatar} alt="" className="w-full h-full object-cover" />
                                        ) : (
                                            <span>{p.avatar || '👤'}</span>
                                        )}
                                    </div>
                                    <span className="flex-1 truncate dr-rank-name">{p.name}</span>
                                    <span className="dr-rank-note">
                                        {p.wasDrawer ? 'a dessiné' : p.guessedThisRound ? 'trouvé' : ''}
                                    </span>
                                    <span className="dr-mono dr-rank-delta" style={{ color: p.roundPoints > 0 ? 'var(--dr-lime)' : p.roundPoints < 0 ? 'var(--dr-red)' : 'transparent' }}>
                                        {p.roundPoints > 0 ? `+${p.roundPoints}` : p.roundPoints < 0 ? p.roundPoints : '0'}
                                    </span>
                                    <span className="dr-mono dr-rank-score">{p.score}</span>
                                </li>
                            ))}
                        </ol>
                    </section>
                </main>
            </div>
        );
    }

    // ── GAME END ──────────────────────────────────────────────────────
    if (gameState === 'GAME_END') {
        const winner = finalResults[0];
        const podium = finalResults.slice(0, 3);
        const rest = finalResults.slice(3);

        // Hauteur des marches (suit la hauteur de l'écran) : 1er > 2e > 3e
        const steps = [
            { h: 'clamp(90px, 26vh, 300px)', medal: '🥇', color: 'var(--dr-amber)' },
            { h: 'clamp(64px, 18vh, 210px)', medal: '🥈', color: '#C9CEE0' },
            { h: 'clamp(48px, 13vh, 150px)', medal: '🥉', color: '#E39A63' },
        ];
        const renderPodium = (p, rank) => {
            if (!p) return <div className="flex-1" />;
            const st = steps[rank];
            return (
                <div className="dr-podium-col dr-pop" style={{ animationDelay: `${(2 - rank) * 140}ms` }}>
                    <div className="dr-ava dr-podium-ava" style={{ borderColor: st.color }}>
                        {p.avatar?.startsWith('/') ? <img src={p.avatar} alt="" className="w-full h-full object-cover" /> : <span>{p.avatar || '👤'}</span>}
                    </div>
                    <div className="dr-h dr-podium-name truncate">{p.name}</div>
                    <div className="dr-mono dr-podium-score">{p.score}</div>
                    <div className="dr-podium-step" style={{ height: st.h, borderTopColor: st.color }}>
                        <span>{st.medal}</span>
                    </div>
                </div>
            );
        };

        return (
            <div className="dr-app dr-lobby min-h-dvh md:h-dvh flex flex-col overflow-y-auto md:overflow-hidden">
                <span className="dr-orb dr-orb-v" /><span className="dr-orb dr-orb-m" />
                <main className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] dr-lobby-gap">
                    {/* Vainqueur + podium */}
                    <section className="flex flex-col min-h-0 dr-fade-up">
                        <div className="text-center shrink-0">
                            <p className="dr-tv-kicker">{winner && finalResults[1] && finalResults[1].score === winner.score ? 'Égalité en tête' : 'Vainqueur'}</p>
                            <h2 className="dr-h dr-reveal-word">{winner?.name}</h2>
                            <p className="dr-mono text-[color:var(--dr-muted)] mt-1" style={{ fontSize: 'clamp(14px,2vh,22px)' }}>{winner?.score} points</p>
                        </div>
                        <div className="dr-podium flex-1 min-h-[200px]">
                            {renderPodium(podium[1], 1)}
                            {renderPodium(podium[0], 0)}
                            {renderPodium(podium[2], 2)}
                        </div>
                    </section>

                    {/* Suite du classement, trophées, actions */}
                    <section className="flex flex-col min-h-0 dr-lobby-gap">
                        {rest.length > 0 && (
                            <div className="dr-card dr-tv-panel flex flex-col min-h-0" style={{ flex: '0 1 auto' }}>
                                <h3 className="dr-tv-panel-title">Classement</h3>
                                <ol className="dr-scroll flex flex-col gap-1 overflow-y-auto min-h-0">
                                    {rest.map((p, i) => (
                                        <li key={p.id} className="dr-rank-row">
                                            <span className="dr-mono dr-rank-n">{i + 4}</span>
                                            <span className="flex-1 truncate dr-rank-name">{p.name}</span>
                                            <span className="dr-mono dr-rank-score">{p.score}</span>
                                        </li>
                                    ))}
                                </ol>
                            </div>
                        )}

                        {awards.length > 0 && (
                            <div className="grid grid-cols-2 gap-2 shrink-0">
                                {awards.map((a, i) => (
                                    <div key={i} className="dr-award">
                                        <span className="dr-award-icon">{a.icon}</span>
                                        <div className="min-w-0">
                                            <div className="dr-label truncate">{a.title}</div>
                                            <div className="font-semibold text-[color:var(--dr-text)] truncate">{a.playerName}</div>
                                            <div className="dr-mono text-xs text-[color:var(--dr-muted)] truncate">{a.value}</div>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}

                        <div className="flex gap-3 shrink-0 mt-auto">
                            <button onClick={restartGame} className="dr-btn dr-btn-primary dr-start flex-[2]">
                                <span className="material-symbols-outlined">replay</span> Rejouer
                            </button>
                            <button onClick={() => { clearHostSession(); navigate('/'); }} className="dr-btn dr-btn-ghost flex-1">
                                <span className="material-symbols-outlined">home</span> Menu
                            </button>
                        </div>
                    </section>
                </main>
            </div>
        );
    }

    return null;
}

export default DrawHostView;
