import { useState, useEffect, useRef } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { socket } from '../../socket';
import { playCountdownSound, playSuccessSound } from '../../utils/audio';
import { BRUSHES, renderStroke, renderAction, createSurface, canvasPixelRatio } from './drawEngine';
import WordMask from './WordMask';
import './DrawStyles.css';

const SESSION_KEY = 'draw-session';
const patchSession = (patch) => {
    try {
        const session = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
        if (session) localStorage.setItem(SESSION_KEY, JSON.stringify({ ...session, ...patch }));
    } catch { /* stockage indisponible */ }
};

// Avatars partagés avec GeoTrackr (60 webp)
const ALL_AVATARS = Array.from({ length: 60 }, (_, i) => `/avatars/avatar_${i + 1}.webp`);

const COLORS = [
    { name: 'Noir',   value: '#000000' },
    { name: 'Rouge',  value: '#e71d36' },
    { name: 'Orange', value: '#ff9f1c' },
    { name: 'Jaune',  value: '#ffe66d' },
    { name: 'Vert',   value: '#00d26a' },
    { name: 'Bleu',   value: '#4ecdc4' },
    { name: 'Violet', value: '#9b59b6' },
    { name: 'Marron', value: '#8b4513' },
    { name: 'Blanc',  value: '#ffffff' },
];

const BRUSH_SIZES = [3, 8, 16, 30];

function DrawPlayerView() {
    const navigate = useNavigate();
    const { roomCode: urlRoomCode } = useParams();

    const [playerName, setPlayerName] = useState('');
    const [avatar, setAvatar] = useState(ALL_AVATARS[0]);
    const [roomCode, setRoomCode] = useState(urlRoomCode || '');
    const [isJoined, setIsJoined] = useState(false);
    const [error, setError] = useState('');

    const [gameState, setGameState] = useState('LOBBY');
    const [isDrawer, setIsDrawer] = useState(false);
    const [currentRound, setCurrentRound] = useState(0);
    const [totalRounds, setTotalRounds] = useState(0);
    const [drawerName, setDrawerName] = useState('');
    const [wordCategory, setWordCategory] = useState('');
    const [wordLength, setWordLength] = useState(0);
    const [myWord, setMyWord] = useState(null);
    const [timer, setTimer] = useState(0);
    const [timePerRound, setTimePerRound] = useState(90);

    const [guess, setGuess] = useState('');
    const [hasGuessed, setHasGuessed] = useState(false);
    const [guessResult, setGuessResult] = useState(null);
    const [myScore, setMyScore] = useState(0);
    const [shakeGuess, setShakeGuess] = useState(false);

    const [selectedColor, setSelectedColor] = useState('#000000');
    const [brushSize, setBrushSize] = useState(8);
    const isDrawingRef = useRef(false);
    const currentStrokeRef = useRef(null);
    // Outil courant : une des brosses de drawEngine, 'fill' (pot) ou 'eraser'.
    // La gomme est un outil à part entière et n'écrase plus la couleur choisie :
    // on la quitte en retrouvant sa couleur et sa taille.
    const [tool, setTool] = useState('pen');
    const isEraser = tool === 'eraser';
    const [countdownVal, setCountdownVal] = useState(0);

    const [revealedWord, setRevealedWord] = useState(null);
    const [finalResults, setFinalResults] = useState([]);
    const [awards, setAwards] = useState([]);

    const [wordMask, setWordMask] = useState('');
    const [roundEnd, setRoundEnd] = useState(null);       // payload de fin de manche
    const [nextRoundIn, setNextRoundIn] = useState(0);    // secondes avant la manche suivante
    const nextRoundAtRef = useRef(null);
    const [toast, setToast] = useState(null);             // { text, tone }
    const toastTimerRef = useRef(null);
    const [drawerAway, setDrawerAway] = useState('');     // nom du dessinateur déconnecté
    const [historyLen, setHistoryLen] = useState(0);      // pour l'état du bouton Annuler
    const [confirmClear, setConfirmClear] = useState(false);
    const confirmClearTimerRef = useRef(null);

    const showToast = (text, tone = 'lime') => {
        setToast({ text, tone, id: Date.now() });
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
        toastTimerRef.current = setTimeout(() => setToast(null), 2600);
    };

    // Retour à l'écran d'accueil (salon fermé, expulsion…)
    const leaveToJoin = (message) => {
        setIsJoined(false);
        setGameState('LOBBY');
        setError(message);
        if (timerRef.current) clearInterval(timerRef.current);
        patchSession({ isJoined: false });
    };

    const canvasRef = useRef(null);
    const canvasContextRef = useRef(null);
    const timerRef = useRef(null);
    const guessInputRef = useRef(null);
    const strokesHistoryRef = useRef([]);
    const countdownIntervalRef = useRef(null);
    // Traits en cours reçus des autres (id → stroke), rendus avant leur validation finale
    const liveStrokesRef = useRef(new Map());
    // Émission throttlée du trait en cours quand c'est nous qui dessinons
    const liveSentCountRef = useRef(0);
    const lastLiveEmitRef = useRef(0);
    const liveEmitTimerRef = useRef(null);

    // Reuse doJoin for mount, manually joining, and silent socket reconnects
    // Une seule demande d'entrée à la fois : au chargement, le montage ET la
    // connexion du socket déclenchent chacun une reprise de session.
    const joiningRef = useRef(false);
    const doJoin = (code, name, userAvatar, silent = false) => {
        if (!name.trim() || !code.trim()) return;
        if (joiningRef.current && silent) return;
        joiningRef.current = true;
        if (!silent) setError('');
        
        socket.emit('draw-join-room', { 
            roomCode: code.toUpperCase(), 
            playerName: name.trim(), 
            avatar: userAvatar 
        }, (response) => {
            joiningRef.current = false;
            if (response.error) {
                if (!silent) {
                    setError(response.error);
                    if (response.error === 'Salon introuvable') patchSession({ isJoined: false });
                } else if (response.error === 'Salon introuvable') {
                    // Le salon a été fermé pendant notre absence : inutile de rester
                    // bloqué. Le code est vidé pour saisir celui du nouveau salon.
                    leaveToJoin('Ce salon est fermé. Entre le code affiché sur l\'écran.');
                    setRoomCode('');
                }
                return;
            }

            setIsJoined(true);
            setError('');
            localStorage.setItem(SESSION_KEY, JSON.stringify({
                name: name.trim(),
                avatar: userAvatar,
                roomCode: code.toUpperCase(),
                isJoined: true
            }));

            // Instantané commun (arrivée, retour après veille, rechargement)
            const state = response.gameState || 'LOBBY';
            setCurrentRound(response.currentRound || 0);
            setTotalRounds(response.totalRounds || 0);
            if (response.timePerRound) setTimePerRound(response.timePerRound);
            setDrawerName(response.currentDrawerName || '');
            setWordCategory(response.wordCategory || '');
            setWordLength(response.wordLength || 0);
            setWordMask(response.wordMask || '');
            if (typeof response.myScore === 'number') setMyScore(response.myScore);
            setDrawerAway('');

            if (state === 'PLAYING') {
                setIsDrawer(!!response.isDrawer);
                setMyWord(response.isDrawer ? response.myWord : null);
                setHasGuessed(!!response.hasGuessed);
                if (!response.hasGuessed) setGuessResult(null);
                // L'historique arrive avant le premier layout du canvas : on le met
                // en file, l'initialisation du canvas le rejouera.
                strokesHistoryRef.current = [];
                drawnStrokeIdsRef.current.clear();
                liveStrokesRef.current.clear();
                (response.canvasHistory || []).forEach(s => drawStroke(s, true));
                redrawAll();
                startTimer(response.timePerRound, response.roundStartTime);
            } else if (state === 'ROUND_END' && response.roundEnd) {
                applyRoundEnd({ ...response.roundEnd, nextRoundAt: response.nextRoundAt });
            } else if (state === 'GAME_END' && response.gameOver) {
                setFinalResults(response.gameOver.results || []);
                setAwards(response.gameOver.awards || []);
            }
            setGameState(state);
        });
    };

    // Load stored session & handle auto-join on mount
    useEffect(() => {
        const stored = localStorage.getItem('draw-session');
        if (stored) {
            try {
                const session = JSON.parse(stored);
                if (session.name) setPlayerName(session.name);
                if (session.avatar) setAvatar(session.avatar);

                const rc = urlRoomCode || session.roomCode;
                if (rc) setRoomCode(rc.toUpperCase());

                if (session.isJoined && rc && session.name) {
                    console.log('[DRAW] Auto-rejoining session on mount...');
                    doJoin(rc, session.name, session.avatar);
                }
            } catch { /* ignore */ }
        } else {
            if (urlRoomCode) setRoomCode(urlRoomCode.toUpperCase());
        }
    }, [urlRoomCode]);

    // Handle connection/reconnection flow (style GeoTrackr)
    useEffect(() => {
        const handleConnect = () => {
            const stored = localStorage.getItem('draw-session');
            if (stored) {
                try {
                    const session = JSON.parse(stored);
                    if (session.isJoined && session.roomCode && session.name) {
                        console.log('[DRAW] Auto-rejoining silently on socket reconnect...');
                        doJoin(session.roomCode, session.name, session.avatar, true);
                    }
                } catch { /* ignore */ }
            }
        };

        socket.on('connect', handleConnect);
        return () => {
            socket.off('connect', handleConnect);
        };
    }, []);

    // Pendant une manche, la page est figée : sur téléphone, dessiner faisait glisser
    // ou rebondir tout l'écran (défilement / « rubber band » iOS).
    useEffect(() => {
        if (gameState !== 'PLAYING') return;
        const root = document.documentElement;
        root.classList.add('dr-lock');
        window.scrollTo(0, 0);
        return () => root.classList.remove('dr-lock');
    }, [gameState]);

    // Les gestionnaires tactiles React sont passifs : leur preventDefault est ignoré.
    // On bloque donc le défilement directement sur le canvas, en non passif.
    useEffect(() => {
        const canvas = canvasRef.current;
        if (gameState !== 'PLAYING' || !isDrawer || !canvas) return;
        const block = (e) => { if (e.cancelable) e.preventDefault(); };
        canvas.addEventListener('touchstart', block, { passive: false });
        canvas.addEventListener('touchmove', block, { passive: false });
        return () => {
            canvas.removeEventListener('touchstart', block);
            canvas.removeEventListener('touchmove', block);
        };
    }, [gameState, isDrawer]);

    useEffect(() => {
        document.body.classList.add('draw-neon');
        return () => {
            document.body.classList.remove('draw-neon');
            if (timerRef.current) clearInterval(timerRef.current);
            if (countdownIntervalRef.current) clearInterval(countdownIntervalRef.current);
            if (liveEmitTimerRef.current) clearTimeout(liveEmitTimerRef.current);
        };
    }, []);

    // Socket listeners
    useEffect(() => {
        if (!isJoined) return;

        const handleRoundStart = (data) => {
            setGameState('PLAYING');
            setCurrentRound(data.round);
            setTotalRounds(data.totalRounds);
            setDrawerName(data.drawerName);
            setWordCategory(data.wordCategory);
            setWordLength(data.wordLength);
            setWordMask(data.wordMask || '');
            setTimePerRound(data.timePerRound);
            setIsDrawer(data.drawerId === socket.id);
            setHasGuessed(false);
            setGuessResult(null);
            setGuess('');
            setMyWord(null);
            setRoundEnd(null);
            setDrawerAway('');
            setConfirmClear(false);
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

        const handleYourWord = (data) => { setMyWord(data); setIsDrawer(true); };
        const handleHint = (data) => { if (data?.wordMask) setWordMask(data.wordMask); };

        const handlePlayerGuessed = (data) => {
            if (data.playerId === socket.id) return;
            showToast(`${data.playerName} a trouvé !`, 'lime');
        };
        const handleDrawerAway = (data) => setDrawerAway(data?.drawerName || 'Le dessinateur');
        const handleDrawerBack = () => setDrawerAway('');
        const handleHostGone = () => { leaveToJoin("L'hôte a fermé la partie."); setRoomCode(''); };

        const handleStroke = (stroke) => {
            // Le trait est finalisé : on abandonne sa version "en cours"
            if (stroke && stroke.id) liveStrokesRef.current.delete(stroke.id);
            drawStroke(stroke, true);
        };
        const handleLiveStroke = (data) => applyLiveStroke(data);
        const handleClear = () => clearCanvas(true);

        const handleUndoStroke = () => {
            strokesHistoryRef.current.pop();
            setHistoryLen(strokesHistoryRef.current.length);
            redrawAll();
        };

        const handleWordSkipped = (data) => {
            setWordCategory(data.wordCategory);
            setWordLength(data.wordLength);
            setWordMask(data.wordMask || '');
            clearCanvas(true);
            if (data.drawerName && !isDrawerRef.current) showToast(`${data.drawerName} change de mot`, 'amber');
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
            nextRoundAtRef.current = null;
            const me = data.results.find(p => p.id === socket.id);
            if (me) setMyScore(me.score);
            // La session reste active : l'hôte peut relancer une partie dans le même salon.
        };

        const handleGameRestarted = () => {
            setGameState('LOBBY');
            setCurrentRound(0);
            setMyScore(0);
            setHasGuessed(false);
            setIsDrawer(false);
            setMyWord(null);
            setRoundEnd(null);
            setFinalResults([]);
            setAwards([]);
            patchSession({ isJoined: true });
        };

        const handleKicked = () => {
            leaveToJoin("Tu as été retiré de la partie par l'hôte.");
            localStorage.removeItem(SESSION_KEY);
        };

        socket.on('draw-game-started', handleGameStarted);
        socket.on('draw-your-word', handleYourWord);
        socket.on('draw-next-round', handleNextRound);
        socket.on('draw-stroke', handleStroke);
        socket.on('draw-stroke-live', handleLiveStroke);
        socket.on('draw-clear', handleClear);
        socket.on('draw-undo-stroke', handleUndoStroke);
        socket.on('draw-word-skipped', handleWordSkipped);
        socket.on('draw-round-ended', handleRoundEnded);
        socket.on('draw-game-over', handleGameOver);
        socket.on('draw-game-restarted', handleGameRestarted);
        socket.on('draw-kicked', handleKicked);
        socket.on('draw-hint', handleHint);
        socket.on('draw-player-guessed', handlePlayerGuessed);
        socket.on('draw-drawer-away', handleDrawerAway);
        socket.on('draw-drawer-back', handleDrawerBack);
        socket.on('draw-host-disconnected', handleHostGone);

        return () => {
            socket.off('draw-hint', handleHint);
            socket.off('draw-player-guessed', handlePlayerGuessed);
            socket.off('draw-drawer-away', handleDrawerAway);
            socket.off('draw-drawer-back', handleDrawerBack);
            socket.off('draw-host-disconnected', handleHostGone);
            socket.off('draw-game-started', handleGameStarted);
            socket.off('draw-your-word', handleYourWord);
            socket.off('draw-next-round', handleNextRound);
            socket.off('draw-stroke', handleStroke);
            socket.off('draw-stroke-live', handleLiveStroke);
            socket.off('draw-clear', handleClear);
            socket.off('draw-undo-stroke', handleUndoStroke);
            socket.off('draw-word-skipped', handleWordSkipped);
            socket.off('draw-round-ended', handleRoundEnded);
            socket.off('draw-game-over', handleGameOver);
            socket.off('draw-game-restarted', handleGameRestarted);
            socket.off('draw-kicked', handleKicked);
        };
    }, [isJoined, roomCode]);

    const isDrawerRef = useRef(false);
    useEffect(() => { isDrawerRef.current = isDrawer; }, [isDrawer]);

    const applyRoundEnd = (data) => {
        setRoundEnd(data);
        setRevealedWord(data.word);
        setDrawerAway('');
        const me = (data.results || []).find(p => p.id === socket.id);
        if (me) setMyScore(me.score);
        nextRoundAtRef.current = data.nextRoundAt || null;
        setNextRoundIn(data.nextRoundAt ? Math.max(0, Math.ceil((data.nextRoundAt - Date.now()) / 1000)) : 0);
    };

    // Décompte de l'écran de fin de manche, calé sur l'horloge du serveur
    useEffect(() => {
        if (gameState !== 'ROUND_END') return;
        const id = setInterval(() => {
            const at = nextRoundAtRef.current;
            setNextRoundIn(at ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : 0);
        }, 250);
        return () => clearInterval(id);
    }, [gameState]);

    // Écran toujours allumé pendant la partie : un téléphone qui se verrouille
    // pendant qu'on regarde le dessin coupe la connexion.
    useEffect(() => {
        if (!isJoined || !('wakeLock' in navigator)) return;
        let lock = null;
        let cancelled = false;
        const acquire = async () => {
            if (cancelled || document.visibilityState !== 'visible') return;
            if (lock && !lock.released) return;
            try { lock = await navigator.wakeLock.request('screen'); } catch { /* refusé : tant pis */ }
        };
        const onVisible = () => { if (document.visibilityState === 'visible') acquire(); };
        acquire();
        document.addEventListener('visibilitychange', onVisible);
        return () => {
            cancelled = true;
            document.removeEventListener('visibilitychange', onVisible);
            if (lock) lock.release().catch(() => {});
        };
    }, [isJoined]);

    useEffect(() => () => {
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
        if (confirmClearTimerRef.current) clearTimeout(confirmClearTimerRef.current);
    }, []);

    const triggerRoundCountdown = () => {
        setCountdownVal(3);
        playCountdownSound();
        
        if (countdownIntervalRef.current) clearInterval(countdownIntervalRef.current);
        let currentVal = 3;
        countdownIntervalRef.current = setInterval(() => {
            currentVal--;
            if (currentVal <= 0) {
                clearInterval(countdownIntervalRef.current);
                setCountdownVal(0);
            } else {
                setCountdownVal(currentVal);
                playCountdownSound();
            }
        }, 1000);
    };

    // Init canvas — ResizeObserver pour éviter le canvas étiré sur mobile
    useEffect(() => {
        if (!canvasRef.current || gameState !== 'PLAYING') return;
        const canvas = canvasRef.current;

        const initCanvas = (w, h) => {
            if (w < 10 || h < 10) return;
            // Résolution native de l'écran (plafonnée à 2×) : trait net sur mobile.
            const dpr = canvasPixelRatio();
            const iw = Math.round(w * dpr), ih = Math.round(h * dpr);
            // Si la taille n'a pas réellement changé, ne pas réinitialiser (éviter d'effacer le canvas)
            if (canvasContextRef.current && canvas.width === iw && canvas.height === ih) return;
            canvas.width = iw;
            canvas.height = ih;
            const ctx = canvas.getContext('2d');
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            ctx.fillStyle = 'white';
            ctx.fillRect(0, 0, iw, ih);
            canvasContextRef.current = ctx;
            // La surface de base suit la taille du canvas visible ; l'appelant
            // rejoue l'historique dessus juste après (redrawAll).
            baseRef.current = createSurface(iw, ih);
        };

        const ro = new ResizeObserver(entries => {
            // Ne jamais réinitialiser (donc effacer) le canvas pendant un tracé en cours (mobile)
            if (isDrawingRef.current) return;
            for (const e of entries) {
                const prevW = canvas.width, prevH = canvas.height;
                initCanvas(e.contentRect.width, e.contentRect.height);
                if (canvas.width !== prevW || canvas.height !== prevH) {
                    redrawAll();
                }
            }
        });
        ro.observe(canvas);

        requestAnimationFrame(() => {
            const r = canvas.getBoundingClientRect();
            initCanvas(r.width, r.height);
            redrawAll();
        });

        return () => ro.disconnect();
    }, [gameState]);

    const startTimer = (duration, startTime) => {
        if (timerRef.current) clearInterval(timerRef.current);
        const update = () => {
            const elapsed = (Date.now() - startTime) / 1000;
            setTimer(Math.max(0, Math.ceil(duration - elapsed)));
        };
        update();
        timerRef.current = setInterval(update, 1000);
    };

    const joinRoom = () => {
        if (!playerName.trim()) { setError('Entrez votre nom'); return; }
        if (!roomCode.trim()) { setError('Entrez le code du salon'); return; }
        doJoin(roomCode, playerName, avatar);
    };

    const drawnStrokeIdsRef = useRef(new Set());

    // ─── Pipeline de rendu ────────────────────────────────────────────
    // Deux surfaces : `base` (hors écran) porte les traits validés et les coups de
    // pot ; le canvas visible est recomposé à partir d'elle, plus les traits en
    // cours. Un trait en cours est ainsi toujours redessiné d'une seule passe sur
    // une surface vierge — sinon le halo du néon s'accumulerait à chaque point
    // ajouté et l'écran du dessinateur divergerait de celui de l'hôte.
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
        if (currentStrokeRef.current) renderStroke(ctx, currentStrokeRef.current);
    };

    // Au plus une recomposition par frame : touchmove tire bien plus vite que ça.
    const scheduleCompose = () => {
        if (composeFrameRef.current) return;
        composeFrameRef.current = requestAnimationFrame(compose);
    };

    // Rejoue tout l'historique sur la surface de base (démarrage, redimensionnement,
    // annulation). Les remplissages en dépendent : ils doivent revoir les traits
    // qui les bornaient, dans le même ordre.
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
            setHistoryLen(strokesHistoryRef.current.length);
        }
        if (action.id) liveStrokesRef.current.delete(action.id);
        // Canvas pas encore dimensionné (historique reçu à la reconnexion, avant
        // le premier layout) : l'action est déjà dans l'historique, redrawAll la
        // rejouera dès l'initialisation.
        if (!baseRef.current) return;
        renderAction(baseRef.current.ctx, action);
        scheduleCompose();
    };

    // Trait en cours d'un autre joueur : on accumule les points reçus, la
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
            setHistoryLen(0);
        }
        rebuildBase();
        scheduleCompose();
    };

    const getCanvasCoords = (e) => {
        const canvas = canvasRef.current;
        const rect = canvas.getBoundingClientRect();
        const src = e.touches ? e.touches[0] : e;
        return {
            x: (src.clientX - rect.left) / rect.width,
            y: (src.clientY - rect.top) / rect.height
        };
    };

    // Envoi des points du trait en cours (~16/s) pour que les autres voient le
    // dessin se tracer sans attendre le lever de doigt.
    const LIVE_EMIT_INTERVAL = 60; // ms

    const flushLiveStroke = (force = false) => {
        const stroke = currentStrokeRef.current;
        if (!stroke || !stroke.id) return;
        if (stroke.points.length <= liveSentCountRef.current) return;

        const now = Date.now();
        const elapsed = now - lastLiveEmitRef.current;
        if (!force && elapsed < LIVE_EMIT_INTERVAL) {
            // Programme un envoi différé pour ne pas perdre les derniers points
            if (!liveEmitTimerRef.current) {
                liveEmitTimerRef.current = setTimeout(() => {
                    liveEmitTimerRef.current = null;
                    flushLiveStroke(true);
                }, LIVE_EMIT_INTERVAL - elapsed);
            }
            return;
        }

        if (liveEmitTimerRef.current) {
            clearTimeout(liveEmitTimerRef.current);
            liveEmitTimerRef.current = null;
        }

        const points = stroke.points.slice(liveSentCountRef.current);
        liveSentCountRef.current = stroke.points.length;
        lastLiveEmitRef.current = now;
        socket.emit('draw-stroke-live', {
            roomCode,
            id: stroke.id,
            color: stroke.color,
            size: stroke.size,
            brush: stroke.brush,
            points
        });
    };

    const newActionId = () => `${socket.id || 'p'}_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;

    const handleDrawStart = (e) => {
        if (!isDrawer || countdownVal > 0) return;
        e.preventDefault();
        const coords = getCanvasCoords(e);

        // Pot de peinture : action ponctuelle, rien à tracer. Elle emprunte
        // 'draw-stroke' comme les traits — le serveur la stocke et la relaie sans
        // l'interpréter, donc annulation et reconnexion marchent sans code dédié.
        if (tool === 'fill') {
            const action = { id: newActionId(), type: 'fill', color: selectedColor, point: coords };
            drawStroke(action, true);
            socket.emit('draw-stroke', { roomCode, stroke: action });
            return;
        }

        isDrawingRef.current = true;
        // Trait en cours stocké dans un ref (rendu synchrone, fiable sur mobile où
        // touchmove est bien plus rapide que les re-render React).
        // L'id est généré dès le début : il identifie le trait pendant le streaming
        // puis lors de sa validation finale.
        currentStrokeRef.current = {
            id: newActionId(),
            color: isEraser ? '#ffffff' : selectedColor,
            size: isEraser ? Math.max(brushSize * 2, 10) : brushSize,
            brush: isEraser ? 'pen' : tool,
            points: [coords]
        };
        liveSentCountRef.current = 0;
        lastLiveEmitRef.current = 0;
        scheduleCompose();
        flushLiveStroke(true);
    };

    const handleDrawMove = (e) => {
        if (!isDrawingRef.current || !isDrawer || countdownVal > 0) return;
        e.preventDefault();
        const stroke = currentStrokeRef.current;
        if (!stroke) return;
        stroke.points.push(getCanvasCoords(e));
        scheduleCompose();
        flushLiveStroke();
    };

    const handleDrawEnd = () => {
        if (!isDrawingRef.current || !isDrawer) return;
        isDrawingRef.current = false;
        const stroke = currentStrokeRef.current;
        currentStrokeRef.current = null;
        if (liveEmitTimerRef.current) {
            clearTimeout(liveEmitTimerRef.current);
            liveEmitTimerRef.current = null;
        }
        liveSentCountRef.current = 0;
        if (stroke && stroke.points.length > 0) {
            // Le trait quitte la couche « en cours » pour la surface de base.
            drawStroke(stroke, true);
            socket.emit('draw-stroke', { roomCode, stroke });
        } else {
            scheduleCompose();
        }
    };

    // « Tout effacer » demande un second appui : sur téléphone il est à un
    // doigt de « Annuler », et un dessin perdu en pleine manche ne revient pas.
    const handleClearCanvas = () => {
        if (!confirmClear) {
            setConfirmClear(true);
            if (confirmClearTimerRef.current) clearTimeout(confirmClearTimerRef.current);
            confirmClearTimerRef.current = setTimeout(() => setConfirmClear(false), 2500);
            return;
        }
        if (confirmClearTimerRef.current) clearTimeout(confirmClearTimerRef.current);
        setConfirmClear(false);
        clearCanvas(true);
        socket.emit('draw-clear', { roomCode });
    };

    const handleUndo = () => {
        if (!isDrawer) return;
        if (strokesHistoryRef.current.length > 0) {
            strokesHistoryRef.current.pop();
            setHistoryLen(strokesHistoryRef.current.length);
            redrawAll();
            socket.emit('draw-undo', { roomCode });
        }
    };

    const [skipping, setSkipping] = useState(false);
    const handleSkipWord = () => {
        if (skipping) return;
        setSkipping(true);
        socket.emit('draw-skip-word', { roomCode }, (r) => {
            setSkipping(false);
            if (r?.success) {
                setMyWord({ word: r.word, category: r.category, hint: r.hint });
                clearCanvas(true);
                if (typeof r.myScore === 'number') setMyScore(r.myScore);
            } else if (r?.error) {
                showToast(r.error, 'red');
            }
        });
    };

    const guessFeedbackTimerRef = useRef(null);
    const flashGuessFeedback = (result) => {
        setGuessResult(result);
        setShakeGuess(true);
        if (guessFeedbackTimerRef.current) clearTimeout(guessFeedbackTimerRef.current);
        guessFeedbackTimerRef.current = setTimeout(() => { setShakeGuess(false); setGuessResult(null); }, 1600);
    };

    const submitGuess = () => {
        const text = guess.trim();
        if (!text || hasGuessed || countdownVal > 0) return;
        setGuess('');
        // Garde le clavier ouvert : on enchaîne les propositions sans retaper sur le champ.
        guessInputRef.current?.focus();
        socket.emit('draw-submit-guess', { roomCode, guess: text }, (r) => {
            if (!r) return;
            if (r.correct) {
                setHasGuessed(true);
                setGuessResult({ correct: true, points: r.points, rank: r.rank, word: r.word });
                setMyScore(prev => prev + r.points);
                playSuccessSound();
                if (navigator.vibrate) navigator.vibrate([30, 40, 60]);
            } else if (r.closeMatch) {
                setGuess(text); // on laisse corriger la faute plutôt que tout retaper
                flashGuessFeedback({ closeMatch: true, message: r.message });
                if (navigator.vibrate) navigator.vibrate(20);
            } else if (!r.error) {
                flashGuessFeedback({ wrong: true, guess: text });
            }
        });
    };

    const timerPct = timePerRound > 0 ? (timer / timePerRound) * 100 : 0;
    const timerClass = timer <= 10 ? 'timer-danger' : timer <= 30 ? 'timer-warning' : '';
    const timerFill = timer <= 10 ? 'dr-timer-low' : timer <= 30 ? 'dr-timer-mid' : 'dr-timer-ok';

    // ── JOIN ──────────────────────────────────────────────────────────
    if (!isJoined) {
        return (
            <div className="dr-app min-h-[100dvh] flex flex-col justify-between overflow-y-auto"
                style={{
                    paddingTop: 'max(env(safe-area-inset-top), 16px)',
                    paddingBottom: 'max(env(safe-area-inset-bottom), 16px)',
                    paddingLeft: 'max(env(safe-area-inset-left), 16px)',
                    paddingRight: 'max(env(safe-area-inset-right), 16px)'
                }}>
                <span className="dr-orb dr-orb-v" /><span className="dr-orb dr-orb-m" />

                <div className="w-full max-w-sm mx-auto flex flex-col gap-3.5 dr-fade-up my-auto py-2">
                    {/* Logo */}
                    <div className="flex-shrink-0 flex items-center justify-center gap-3">
                        <div className="dr-logo-mark w-11 h-11">
                            <span className="material-symbols-outlined text-2xl">stylus_note</span>
                        </div>
                        <div>
                            <h1 className="dr-h text-2xl leading-none">DRAW <span className="dr-grad-text">ME</span></h1>
                            <p className="dr-eyebrow mt-1">Rejoindre une partie</p>
                        </div>
                    </div>

                    {error && (
                        <div className="dr-card-2 p-3 text-center text-sm font-semibold text-[color:var(--dr-red)] dr-pop"
                            style={{ borderColor: 'rgba(251,85,112,0.4)', background: 'rgba(251,85,112,0.1)' }}>
                            {error}
                        </div>
                    )}

                    {/* Code + pseudo */}
                    <div className="dr-card p-4 flex flex-col gap-3">
                        <div className="flex flex-col gap-1.5">
                            <label className="dr-eyebrow">Code du salon</label>
                            <input
                                type="text"
                                className="dr-input dr-mono text-center text-xl uppercase tracking-[0.3em] py-2.5"
                                placeholder="ABCDE1"
                                value={roomCode}
                                onChange={(e) => setRoomCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))}
                                maxLength={6}
                                autoComplete="off"
                                autoCapitalize="characters"
                            />
                        </div>
                        <div className="flex flex-col gap-1.5">
                            <label className="dr-eyebrow">Ton pseudo</label>
                            <input
                                type="text"
                                className="dr-input text-sm py-2.5"
                                placeholder="Picasso"
                                value={playerName}
                                onChange={(e) => setPlayerName(e.target.value)}
                                maxLength={14}
                                autoComplete="nickname"
                                onKeyDown={(e) => e.key === 'Enter' && joinRoom()}
                            />
                        </div>
                    </div>

                    {/* Avatars */}
                    <div className="flex flex-col gap-1.5">
                        <label className="dr-eyebrow flex items-center justify-between">
                            <span>Choisis ton avatar</span>
                            <span className="w-6 h-6 dr-ava dr-ava-ring">
                                <img src={avatar} alt="" className="w-full h-full object-cover" />
                            </span>
                        </label>
                        {/* Tailles fixes : avec une grille + aspect-ratio, certains navigateurs mobiles
                            écrasaient la hauteur des lignes et les avatars se chevauchaient. */}
                        <div className="dr-scroll dr-avatar-picker dr-card-2">
                            {ALL_AVATARS.slice(0, 30).map((url) => (
                                <button
                                    key={url}
                                    type="button"
                                    onClick={() => setAvatar(url)}
                                    className={`dr-ava dr-avatar-choice ${avatar === url ? 'active' : ''}`}
                                    aria-label="Choisir cet avatar"
                                    aria-pressed={avatar === url}
                                >
                                    <img src={url} alt="" className="w-full h-full object-cover" />
                                </button>
                            ))}
                        </div>
                    </div>

                    {/* Actions */}
                    <div className="flex flex-col gap-2 pt-1">
                        <button onClick={joinRoom} className="dr-btn dr-btn-primary w-full py-3 text-base">
                            <span className="material-symbols-outlined text-lg">bolt</span>
                            Rejoindre la partie
                        </button>
                        <button onClick={() => navigate('/draw')} className="dr-btn dr-btn-ghost py-2 text-sm mx-auto">
                            <span className="material-symbols-outlined text-base">arrow_back</span> Retour
                        </button>
                    </div>
                </div>
            </div>
        );
    }

    // ── LOBBY ─────────────────────────────────────────────────────────
    if (gameState === 'LOBBY') {
        return (
            <div className="dr-app min-h-[100dvh] flex items-center justify-center p-4 overflow-y-auto"
                style={{
                    paddingTop: 'max(env(safe-area-inset-top), 20px)',
                    paddingBottom: 'max(env(safe-area-inset-bottom), 20px)',
                    paddingLeft: 'max(env(safe-area-inset-left), 16px)',
                    paddingRight: 'max(env(safe-area-inset-right), 16px)'
                }}>
                <span className="dr-orb dr-orb-v" /><span className="dr-orb dr-orb-m" /><span className="dr-orb dr-orb-c" />

                <div className="flex flex-col items-center gap-5 max-w-xs w-full dr-fade-up my-auto">
                    <div className="w-24 h-24 dr-ava dr-ava-ring">
                        <img src={avatar} alt="" className="w-full h-full object-cover" />
                    </div>
                    <div className="text-center">
                        <h2 className="dr-h text-2xl">{playerName}</h2>
                        <div className="dr-pill dr-pill-violet mt-2">
                            <span className="material-symbols-outlined text-sm">tag</span>
                            <span className="dr-mono tracking-widest">{roomCode}</span>
                        </div>
                    </div>
                    <div className="dr-card w-full p-5 flex flex-col items-center gap-2.5">
                        <div className="flex gap-1.5">
                            <span className="w-2.5 h-2.5 rounded-full bg-[color:var(--dr-violet)] animate-bounce" style={{ animationDelay: '0ms' }} />
                            <span className="w-2.5 h-2.5 rounded-full bg-[color:var(--dr-magenta)] animate-bounce" style={{ animationDelay: '150ms' }} />
                            <span className="w-2.5 h-2.5 rounded-full bg-[color:var(--dr-cyan)] animate-bounce" style={{ animationDelay: '300ms' }} />
                        </div>
                        <p className="dr-h text-base text-center">En attente du lancement…</p>
                        <p className="text-xs text-[color:var(--dr-muted)] text-center">L'hôte va bientôt démarrer la partie.</p>
                    </div>
                </div>
            </div>
        );
    }

    const toastColors = {
        lime: { bg: 'rgba(74,222,128,0.16)', border: 'rgba(74,222,128,0.5)', color: 'var(--dr-lime)' },
        amber: { bg: 'rgba(251,191,36,0.16)', border: 'rgba(251,191,36,0.5)', color: 'var(--dr-amber)' },
        red: { bg: 'rgba(251,85,112,0.16)', border: 'rgba(251,85,112,0.5)', color: 'var(--dr-red)' },
    };
    const toastEl = toast && (
        <div key={toast.id} className="absolute left-1/2 -translate-x-1/2 z-40 pointer-events-none dr-pop"
            style={{ top: 'calc(max(env(safe-area-inset-top), 6px) + 44px)' }}>
            <div className="px-3.5 py-1.5 rounded-full text-xs font-bold whitespace-nowrap backdrop-blur-md border"
                style={{ background: toastColors[toast.tone]?.bg, borderColor: toastColors[toast.tone]?.border, color: toastColors[toast.tone]?.color }}>
                {toast.text}
            </div>
        </div>
    );

    // ── PLAYING — DESSINATEUR ─────────────────────────────────────────
    if (gameState === 'PLAYING' && isDrawer) {
        return (
            <div className="dr-app dr-draw-screen h-[100dvh] max-h-[100dvh] flex flex-col overflow-hidden relative"
                style={{
                    paddingTop: 'max(env(safe-area-inset-top), 6px)',
                    paddingBottom: 'max(env(safe-area-inset-bottom), 6px)',
                    paddingLeft: 'max(env(safe-area-inset-left), 8px)',
                    paddingRight: 'max(env(safe-area-inset-right), 8px)'
                }}>

                {countdownVal > 0 && (
                    <div className="absolute inset-0 z-50 flex flex-col items-center justify-center bg-[#08080F]/90 backdrop-blur-md">
                        <div key={countdownVal} className="dr-countdown text-[6rem] leading-none">{countdownVal}</div>
                        <div className="dr-h text-base mt-2 text-[color:var(--dr-muted)]">Prépare-toi à dessiner…</div>
                        {myWord && (
                            <div className="mt-5 px-5 py-3 rounded-2xl text-center max-w-[90%]"
                                style={{ background: 'var(--dr-grad)', boxShadow: 'var(--dr-glow-v)' }}>
                                <div className="dr-h text-3xl text-white leading-tight">{myWord.word}</div>
                                {myWord.hint && <div className="text-xs text-white/85 mt-1">{myWord.hint}</div>}
                            </div>
                        )}
                    </div>
                )}

                {toastEl}

                {/* Barre haute : chrono + manche + changer de mot */}
                <div className="flex items-center gap-2 px-1 py-1 flex-shrink-0">
                    <div className={`dr-mono font-bold text-lg leading-none ${timerClass} text-[color:var(--dr-text)] min-w-[2.6rem]`}>{timer}s</div>
                    <div className="flex-1 dr-timer-track" style={{ height: '6px' }}>
                        <div className={`dr-timer-fill ${timerFill}`} style={{ width: `${timerPct}%` }} />
                    </div>
                    <div className="dr-pill dr-pill-violet text-[10px] py-0.5 px-1.5"><span className="dr-mono">{currentRound}/{totalRounds}</span></div>
                    <button
                        onClick={handleSkipWord}
                        disabled={skipping || !myWord}
                        className="dr-btn dr-btn-ghost text-[11px] py-1.5 px-2.5 flex items-center gap-1 min-h-[36px]"
                        style={{ background: 'rgba(255,255,255,0.08)', borderColor: 'rgba(255,255,255,0.2)' }}
                        aria-label="Changer de mot (moins 40 points)"
                    >
                        <span className={`material-symbols-outlined text-sm ${skipping ? 'animate-spin' : ''}`}>refresh</span>
                        <span>Autre mot <span className="text-[color:var(--dr-red)]">-40</span></span>
                    </button>
                </div>

                {/* Mot à dessiner : toujours lisible d'un coup d'œil */}
                <div className="flex-shrink-0 px-1 pb-1">
                    <div className="px-3 py-1.5 rounded-xl flex items-center gap-2 border min-h-[40px]"
                        style={{ background: 'var(--dr-grad)', borderColor: 'rgba(255,255,255,0.25)', boxShadow: 'var(--dr-glow-v)' }}>
                        <span className="text-[10px] uppercase tracking-widest text-white/75 font-semibold flex-shrink-0">Dessine</span>
                        <div className="min-w-0 flex-1">
                            <div className="dr-h text-base text-white leading-tight truncate">{myWord ? myWord.word : '…'}</div>
                            {myWord?.hint && <div className="text-[10px] text-white/85 leading-tight truncate">{myWord.hint}</div>}
                        </div>
                        <span className="text-[10px] text-white/75 font-medium flex-shrink-0 truncate max-w-[30%]">{myWord?.category || wordCategory}</span>
                    </div>
                </div>

                {/* Canvas Area */}
                <div className="dr-canvas-area flex-1 min-h-0 min-w-0 w-full flex items-center justify-center p-1 relative">
                    <div className="canvas-container-4-3">
                        <canvas
                            ref={canvasRef}
                            className="draw-canvas"
                            onMouseDown={handleDrawStart}
                            onMouseMove={handleDrawMove}
                            onMouseUp={handleDrawEnd}
                            onMouseLeave={handleDrawEnd}
                            onTouchStart={handleDrawStart}
                            onTouchMove={handleDrawMove}
                            onTouchEnd={handleDrawEnd}
                        />
                    </div>
                </div>

                {/* Compact Consolidated Toolbar */}
                <div className="flex-shrink-0 px-0.5 pt-1 pb-1 flex flex-col gap-1.5">
                    <div className="dr-card p-1.5 sm:p-2 flex flex-col gap-1.5">
                        {/* Row 1: Colors */}
                        <div className="flex items-center justify-between gap-1 px-1.5 py-1">
                            {COLORS.map(c => {
                                const isSel = selectedColor === c.value && !isEraser;
                                return (
                                    <button
                                        key={c.value}
                                        type="button"
                                        onClick={() => {
                                            setSelectedColor(c.value);
                                            setTool(t => (t === 'eraser' ? 'pen' : t));
                                        }}
                                        className="dr-color-dot"
                                        style={{
                                            backgroundColor: c.value,
                                            transform: isSel ? 'scale(1.22)' : 'scale(1)',
                                            border: c.value === '#ffffff' ? '1px solid #ccc' : '1px solid rgba(0,0,0,0.25)',
                                            boxShadow: isSel ? '0 0 0 2px #fff, 0 0 10px rgba(255,255,255,0.8)' : undefined,
                                        }}
                                        aria-label={c.name}
                                        title={c.name}
                                    />
                                );
                            })}
                        </div>

                        {/* Ligne 2 : outils + annuler / effacer */}
                        <div className="flex items-center justify-between gap-1 pt-1 border-t border-[color:var(--dr-line)]">
                            {/* Brushes */}
                            <div className="flex items-center gap-1">
                                {BRUSHES.map(b => (
                                    <button
                                        key={b.id}
                                        type="button"
                                        onClick={() => setTool(b.id)}
                                        className={`dr-icon-btn-sm ${tool === b.id && !isEraser ? 'active' : ''}`}
                                        aria-label={b.label}
                                        title={b.label}
                                    >
                                        <span className="material-symbols-outlined text-base">{b.icon}</span>
                                    </button>
                                ))}
                                <button
                                    type="button"
                                    onClick={() => setTool('fill')}
                                    className={`dr-icon-btn-sm ${tool === 'fill' && !isEraser ? 'active' : ''}`}
                                    aria-label="Pot de peinture"
                                    title="Pot de peinture"
                                >
                                    <span className="material-symbols-outlined text-base">format_color_fill</span>
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setTool('eraser')}
                                    className={`dr-icon-btn-sm ${isEraser ? 'active' : ''}`}
                                    aria-label="Gomme"
                                    title="Gomme"
                                >
                                    <span className="material-symbols-outlined text-base">ink_eraser</span>
                                </button>
                            </div>

                            <div className="flex-1" />

                            {/* Actions */}
                            <div className="flex items-center gap-1">
                                <button
                                    type="button"
                                    onClick={handleUndo}
                                    disabled={historyLen === 0}
                                    className="dr-icon-btn-sm"
                                    aria-label="Annuler"
                                    title="Annuler"
                                >
                                    <span className="material-symbols-outlined text-base">undo</span>
                                </button>
                                <button
                                    type="button"
                                    onClick={handleClearCanvas}
                                    disabled={historyLen === 0 && !confirmClear}
                                    className={`dr-icon-btn-sm ${confirmClear ? 'dr-pop' : ''}`}
                                    aria-label={confirmClear ? 'Confirmer : tout effacer' : 'Tout effacer'}
                                    title="Tout effacer"
                                    style={confirmClear
                                        ? { width: 'auto', padding: '0 8px', color: '#fff', background: 'var(--dr-red)', borderColor: 'var(--dr-red)', fontSize: 11, fontWeight: 700 }
                                        : { color: 'var(--dr-red)', borderColor: 'rgba(251,85,112,0.4)' }}
                                >
                                    {confirmClear ? 'Effacer ?' : <span className="material-symbols-outlined text-base">delete</span>}
                                </button>
                            </div>
                        </div>

                        {/* Ligne 3 : épaisseur (séparée : 3 rangées tiennent sur un téléphone de 360 px) */}
                        <div className="flex items-center gap-2 px-1">
                            <span className="text-[10px] uppercase tracking-widest font-semibold text-[color:var(--dr-dim)] flex-shrink-0">Épaisseur</span>
                            {/* Sizes */}
                            <div className="flex items-center gap-1.5 flex-1 justify-end">
                                {BRUSH_SIZES.map((size, idx) => (
                                    <button
                                        key={size}
                                        type="button"
                                        onClick={() => setBrushSize(size)}
                                        disabled={tool === 'fill'}
                                        className={`dr-icon-btn-sm ${brushSize === size && tool !== 'fill' ? 'active' : ''}`}
                                        aria-label={`Taille ${size}`}
                                        title={`Taille ${size}`}
                                    >
                                        <div className="rounded-full bg-current"
                                            style={{ width: 4 + idx * 3.5, height: 4 + idx * 3.5 }} />
                                    </button>
                                ))}
                            </div>

                        </div>
                    </div>
                </div>
            </div>
        );
    }

    // ── PLAYING — DEVINEUR ────────────────────────────────────────────
    if (gameState === 'PLAYING' && !isDrawer) {
        return (
            <div className="dr-app h-[100dvh] max-h-[100dvh] flex flex-col overflow-hidden relative"
                style={{
                    paddingTop: 'max(env(safe-area-inset-top), 6px)',
                    paddingBottom: 'max(env(safe-area-inset-bottom), 6px)',
                    paddingLeft: 'max(env(safe-area-inset-left), 8px)',
                    paddingRight: 'max(env(safe-area-inset-right), 8px)'
                }}>

                {countdownVal > 0 && (
                    <div className="absolute inset-0 z-50 flex flex-col items-center justify-center bg-[#08080F]/90 backdrop-blur-md">
                        <div key={countdownVal} className="dr-countdown text-[6rem] leading-none">{countdownVal}</div>
                        <div className="dr-h text-base mt-2 text-[color:var(--dr-muted)]">Prépare-toi à deviner !</div>
                        <div className="text-sm text-[color:var(--dr-muted)] mt-3"><span className="dr-h text-[color:var(--dr-text)]">{drawerName}</span> va dessiner</div>
                    </div>
                )}

                {toastEl}

                {/* Header — timer + score + round */}
                <div className="flex items-center gap-2 px-1 py-1 flex-shrink-0 border-b border-[color:var(--dr-line)]">
                    <div className={`dr-mono font-bold text-lg leading-none ${timerClass} text-[color:var(--dr-text)]`}>{timer}s</div>
                    <div className="flex-1 dr-timer-track" style={{ height: '6px' }}>
                        <div className={`dr-timer-fill ${timerFill}`} style={{ width: `${timerPct}%` }} />
                    </div>
                    <div className="dr-pill dr-pill-violet text-[10px] py-0.5 px-1.5"><span className="dr-mono">{currentRound}/{totalRounds}</span></div>
                    <div className="dr-mono font-bold text-xs text-[color:var(--dr-lime)] px-1.5 py-0.5 rounded bg-[rgba(74,222,128,0.1)]">{myScore} pts</div>
                </div>

                {/* Dessinateur + mot masqué (les lettres révélées apparaissent en indice) */}
                <div className="flex flex-col gap-1 px-1 py-1.5 flex-shrink-0 bg-[rgba(139,92,246,0.06)] border-b border-[color:var(--dr-line)]">
                    <div className="flex items-center justify-between gap-2">
                        <div className="text-xs text-[color:var(--dr-muted)] flex items-center gap-1 min-w-0">
                            <span className="material-symbols-outlined text-sm text-[color:var(--dr-violet-lt)]">stylus_note</span>
                            <span className="dr-h text-xs text-[color:var(--dr-text)] truncate">{drawerName}</span>
                            <span className="flex-shrink-0">dessine</span>
                        </div>
                        <span className="dr-pill dr-pill-cyan text-[9px] py-0.5 px-1.5 flex-shrink-0">{wordCategory}</span>
                    </div>
                    {hasGuessed && guessResult?.word ? (
                        <div className="dr-h text-center text-base text-[color:var(--dr-lime)] tracking-wide">{guessResult.word}</div>
                    ) : (
                        <WordMask mask={wordMask || '_'.repeat(wordLength)} />
                    )}
                </div>

                {drawerAway && (
                    <div className="mx-1 mt-1 px-3 py-1.5 rounded-lg text-[11px] font-semibold text-center flex-shrink-0 flex items-center justify-center gap-1.5"
                        style={{ background: 'rgba(251,191,36,0.12)', color: 'var(--dr-amber)', border: '1px solid rgba(251,191,36,0.35)' }}>
                        <span className="material-symbols-outlined text-sm animate-spin" style={{ animationDuration: '2s' }}>progress_activity</span>
                        {drawerAway} a perdu la connexion… on l'attend
                    </div>
                )}

                {/* Canvas Area */}
                <div className="dr-canvas-area flex-1 min-h-0 min-w-0 w-full flex items-center justify-center p-1 relative">
                    <div className="canvas-container-4-3 draw-canvas-viewer">
                        <canvas ref={canvasRef} className="draw-canvas" />
                    </div>
                </div>

                {/* Trouvé : le dessin reste visible, la saisie laisse place au résultat */}
                {hasGuessed && (
                    <div className="w-full flex-shrink-0 px-1 pt-1 pb-1">
                        <div className="dr-card-2 px-3 py-2 flex items-center gap-2.5 dr-pop"
                            style={{ borderColor: 'rgba(74,222,128,0.45)', background: 'rgba(74,222,128,0.1)' }}>
                            <span className="material-symbols-outlined text-3xl text-[color:var(--dr-lime)]" style={{ fontVariationSettings: "'FILL' 1" }}>check_circle</span>
                            <div className="flex-1 min-w-0">
                                <div className="dr-h text-base dr-glow-lime leading-tight">Bravo ! Trouvé</div>
                                <div className="text-[11px] text-[color:var(--dr-muted)]">
                                    {guessResult?.rank ? `${guessResult.rank === 1 ? '1er' : `${guessResult.rank}e`} à trouver` : 'Attends la fin de la manche'}
                                </div>
                            </div>
                            {guessResult?.points ? <div className="dr-mono font-bold text-lg text-[color:var(--dr-lime)]">+{guessResult.points}</div> : null}
                        </div>
                    </div>
                )}

                {/* Bottom Input Area */}
                {!hasGuessed && (
                    <div className="w-full flex-shrink-0 px-1 pt-1 pb-1">
                        {guessResult?.closeMatch && (
                            <div className="text-center text-[11px] font-bold text-[color:var(--dr-amber)] mb-1 flex items-center justify-center gap-1 dr-slide-in">
                                <span className="material-symbols-outlined text-xs">local_fire_department</span> Très proche ! Vérifie l'orthographe
                            </div>
                        )}
                        {guessResult?.wrong && (
                            <div className="text-center text-[11px] font-semibold text-[color:var(--dr-red)] mb-1 truncate dr-slide-in">
                                ✗ Ce n'est pas « {guessResult.guess} »
                            </div>
                        )}
                        <div className={`flex gap-1.5 ${shakeGuess ? 'shake-input' : ''}`}>
                            <input
                                ref={guessInputRef}
                                type="text"
                                className="dr-input flex-1 text-sm py-2.5"
                                placeholder="Tape ta réponse…"
                                value={guess}
                                onChange={(e) => setGuess(e.target.value)}
                                onKeyDown={(e) => e.key === 'Enter' && submitGuess()}
                                disabled={hasGuessed || countdownVal > 0}
                                autoComplete="off"
                                autoCorrect="off"
                                autoCapitalize="none"
                                spellCheck="false"
                                enterKeyHint="send"
                                maxLength={60}
                                style={shakeGuess ? { borderColor: guessResult?.wrong ? 'var(--dr-red)' : 'var(--dr-amber)' } : undefined}
                            />
                            <button
                                onClick={submitGuess}
                                disabled={hasGuessed || !guess.trim() || countdownVal > 0}
                                onMouseDown={(e) => e.preventDefault()}
                                className="dr-btn dr-btn-primary px-4 py-2 min-w-[48px]"
                                aria-label="Valider ma réponse"
                            >
                                <span className="material-symbols-outlined text-base" style={{ fontVariationSettings: "'FILL' 1" }}>send</span>
                            </button>
                        </div>
                    </div>
                )}
            </div>
        );
    }

    // ── ROUND END ─────────────────────────────────────────────────────
    if (gameState === 'ROUND_END') {
        const results = roundEnd?.results || [];
        const meIdx = results.findIndex(p => p.id === socket.id);
        const me = meIdx >= 0 ? results[meIdx] : null;
        const wasDrawer = !!me?.wasDrawer;
        const found = !!me?.guessedThisRound;
        const headline = roundEnd?.drawerLeft
            ? { text: 'Le dessinateur est parti', color: 'var(--dr-amber)', icon: 'wifi_off' }
            : wasDrawer
                ? (roundEnd?.guessersCount > 0
                    ? { text: `${roundEnd.guessersCount} joueur${roundEnd.guessersCount > 1 ? 's ont' : ' a'} trouvé ton dessin !`, color: 'var(--dr-lime)', icon: 'palette' }
                    : { text: "Personne n'a trouvé…", color: 'var(--dr-red)', icon: 'sentiment_dissatisfied' })
                : found
                    ? { text: 'Bien joué !', color: 'var(--dr-lime)', icon: 'check_circle' }
                    : { text: 'Raté pour cette fois', color: 'var(--dr-red)', icon: 'cancel' };

        return (
            <div className="dr-app min-h-[100dvh] flex items-center justify-center p-4 overflow-y-auto"
                style={{
                    paddingTop: 'max(env(safe-area-inset-top), 20px)',
                    paddingBottom: 'max(env(safe-area-inset-bottom), 20px)',
                    paddingLeft: 'max(env(safe-area-inset-left), 16px)',
                    paddingRight: 'max(env(safe-area-inset-right), 16px)'
                }}>
                <span className="dr-orb dr-orb-v" /><span className="dr-orb dr-orb-m" />
                <div className="w-full max-w-xs flex flex-col items-center gap-3.5 dr-fade-up my-auto">
                    <div className="dr-card dr-card-glow w-full p-5 text-center">
                        <div className="dr-eyebrow">Le mot était</div>
                        <h2 className="dr-h text-3xl dr-grad-text mt-1 break-words">{revealedWord?.word}</h2>
                        <div className="flex items-center justify-center gap-1.5 mt-3 text-sm font-semibold" style={{ color: headline.color }}>
                            <span className="material-symbols-outlined text-base" style={{ fontVariationSettings: "'FILL' 1" }}>{headline.icon}</span>
                            {headline.text}
                        </div>
                    </div>

                    <div className="dr-card w-full p-4 flex items-center justify-between">
                        <div>
                            <div className="dr-eyebrow">Ton score</div>
                            <div className="dr-mono text-4xl font-bold text-[color:var(--dr-text)] leading-none mt-1">{myScore}</div>
                        </div>
                        <div className="text-right">
                            {me && me.roundPoints !== 0 && (
                                <div className="dr-mono text-lg font-bold" style={{ color: me.roundPoints > 0 ? 'var(--dr-lime)' : 'var(--dr-red)' }}>
                                    {me.roundPoints > 0 ? '+' : ''}{me.roundPoints}
                                </div>
                            )}
                            {meIdx >= 0 && (
                                <div className="text-xs text-[color:var(--dr-muted)]">{meIdx === 0 ? '1er' : `${meIdx + 1}e`} / {results.length}</div>
                            )}
                        </div>
                    </div>

                    {results.length > 0 && (
                        <div className="dr-card w-full p-3 flex flex-col gap-1">
                            {results.slice(0, 5).map((p, i) => (
                                <div key={p.id} className="flex items-center gap-2 text-sm px-1.5 py-1 rounded-lg"
                                    style={p.id === socket.id ? { background: 'rgba(139,92,246,0.15)' } : undefined}>
                                    <span className="dr-mono w-4 text-center text-[color:var(--dr-muted)] font-bold">{i + 1}</span>
                                    <span className="flex-1 truncate text-[color:var(--dr-text)]">{p.name}</span>
                                    {p.roundPoints > 0 && <span className="dr-mono text-[11px] text-[color:var(--dr-lime)]">+{p.roundPoints}</span>}
                                    <span className="dr-mono font-bold text-[color:var(--dr-text)] w-12 text-right">{p.score}</span>
                                </div>
                            ))}
                        </div>
                    )}

                    <p className="dr-eyebrow flex items-center gap-1.5 mt-1">
                        <span className="material-symbols-outlined text-sm animate-spin" style={{ animationDuration: '2s' }}>progress_activity</span>
                        {roundEnd?.isLastRound
                            ? (nextRoundIn > 0 ? `Podium dans ${nextRoundIn}s` : 'Podium…')
                            : (nextRoundIn > 0 ? `Manche suivante dans ${nextRoundIn}s` : 'Manche suivante…')}
                    </p>
                </div>
            </div>
        );
    }

    // ── GAME END ──────────────────────────────────────────────────────
    if (gameState === 'GAME_END') {
        // Ex æquo : même score, même place
        const meFinal = finalResults.find(p => p.id === socket.id);
        const myRank = meFinal ? 1 + finalResults.filter(p => p.score > meFinal.score).length : 0;
        const winner = finalResults[0];
        const medals = ['🥇', '🥈', '🥉'];
        const rankColor = myRank === 1 ? 'var(--dr-amber)' : myRank === 2 ? 'var(--dr-cyan)' : myRank === 3 ? 'var(--dr-magenta)' : 'var(--dr-violet)';

        return (
            <div className="dr-app min-h-[100dvh] flex items-center justify-center p-4 overflow-y-auto"
                style={{
                    paddingTop: 'max(env(safe-area-inset-top), 20px)',
                    paddingBottom: 'max(env(safe-area-inset-bottom), 20px)',
                    paddingLeft: 'max(env(safe-area-inset-left), 16px)',
                    paddingRight: 'max(env(safe-area-inset-right), 16px)'
                }}>
                <span className="dr-orb dr-orb-v" /><span className="dr-orb dr-orb-m" /><span className="dr-orb dr-orb-c" />

                <div className="w-full max-w-xs flex flex-col gap-3.5 dr-fade-up my-auto py-2">
                    {/* My result */}
                    <div className="dr-card dr-card-glow p-5 text-center dr-pop" style={{ borderColor: rankColor }}>
                        <div className="text-4xl mb-1">{medals[myRank - 1] || '🎨'}</div>
                        <h2 className="dr-h text-2xl" style={{ color: rankColor }}>
                            {myRank === 1 ? 'Victoire !' : `${myRank}ᵉ place`}
                        </h2>
                        <div className="dr-mono text-3xl font-bold text-[color:var(--dr-text)] mt-1">{myScore}<span className="text-base text-[color:var(--dr-muted)] ml-1">pts</span></div>
                        {myRank !== 1 && (
                            <div className="text-xs text-[color:var(--dr-muted)] mt-1.5">
                                Vainqueur : <span className="dr-h text-xs dr-grad-text">{winner?.name}</span>
                            </div>
                        )}
                    </div>

                    {/* Full ranking */}
                    <div className="dr-card p-3.5">
                        <div className="dr-eyebrow mb-2.5">Classement final</div>
                        <div className="flex flex-col gap-1.5 max-h-48 overflow-y-auto dr-scroll pr-1">
                            {finalResults.map((p, i) => {
                                const me = p.id === socket.id;
                                return (
                                    <div key={p.id} className={`flex items-center gap-2 p-2 rounded-xl text-sm dr-slide-in ${me ? 'dr-card-2' : ''}`}
                                        style={{ animationDelay: `${i * 40}ms`, ...(me ? { borderColor: 'rgba(139,92,246,0.5)', background: 'rgba(139,92,246,0.12)' } : {}) }}>
                                        <span className="dr-mono w-6 text-center font-bold text-[color:var(--dr-muted)]">{medals[i] || `${i + 1}`}</span>
                                        <span className={`flex-1 truncate ${me ? 'dr-h text-sm' : 'font-medium text-[color:var(--dr-text)]'}`}>{p.name}</span>
                                        <span className="dr-mono font-bold text-[color:var(--dr-lime)]">{p.score}</span>
                                    </div>
                                );
                            })}
                        </div>
                    </div>

                    {/* Awards */}
                    {awards.length > 0 && (
                        <div className="grid grid-cols-2 gap-2">
                            {awards.map((a, i) => (
                                <div key={i} className="dr-card-2 p-2.5 text-center">
                                    <div className="text-xl mb-0.5">{a.icon}</div>
                                    <div className="dr-eyebrow text-[color:var(--dr-violet-lt)]">{a.title}</div>
                                    <div className="text-xs font-semibold text-[color:var(--dr-text)] truncate mt-0.5">{a.playerName}</div>
                                </div>
                            ))}
                        </div>
                    )}

                    <p className="text-[11px] text-center text-[color:var(--dr-muted)] flex items-center justify-center gap-1.5">
                        <span className="material-symbols-outlined text-sm">replay</span>
                        Reste ici : si l'hôte relance, tu rejoues automatiquement.
                    </p>
                    <button onClick={() => { patchSession({ isJoined: false }); navigate('/'); }} className="dr-btn dr-btn-ghost w-full py-3">
                        <span className="material-symbols-outlined text-lg">home</span> Quitter
                    </button>
                </div>
            </div>
        );
    }

    return null;
}

export default DrawPlayerView;
