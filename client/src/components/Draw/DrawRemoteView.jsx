import { useState, useEffect, useRef, useCallback } from 'react';
import { useParams, useSearchParams, useNavigate } from 'react-router-dom';
import { socket } from '../../socket';
import { CATEGORY_LABELS, sortCategories } from './categories';
import './DrawStyles.css';

/**
 * Télécommande Draw Me : le téléphone de l'animateur règle et pilote la partie
 * affichée sur la TV (lancer, terminer une manche, passer, rejouer).
 * Accès par lien secret (QR affiché à la demande sur la TV) : /draw/remote/CODE?t=JETON
 * Elle ne voit jamais le mot à dessiner, l'animateur peut donc jouer aussi.
 */


const TOKEN_KEY = 'draw-remote-token';

function DrawRemoteView() {
    const { roomCode: rawCode } = useParams();
    const roomCode = (rawCode || '').toUpperCase();
    const [params] = useSearchParams();
    const navigate = useNavigate();

    // Le jeton vient du QR ; on le garde pour survivre à un rechargement sans paramètre.
    const token = params.get('t') || sessionStorage.getItem(`${TOKEN_KEY}-${roomCode}`) || '';

    const [status, setStatus] = useState('connecting'); // connecting | ok | error
    const [error, setError] = useState('');
    const [gameState, setGameState] = useState('LOBBY');
    const [players, setPlayers] = useState([]);
    const [settings, setSettings] = useState({ roundsPerPlayer: 2, timePerRound: 90, categories: ['all'] });
    const [categories, setCategories] = useState([]);
    const [round, setRound] = useState({ current: 0, total: 0 });
    const [drawerName, setDrawerName] = useState('');
    const [roundTiming, setRoundTiming] = useState(null); // { start, duration }
    const [guessed, setGuessed] = useState(0);
    const [lastWord, setLastWord] = useState('');
    const [nextAt, setNextAt] = useState(null);
    const [now, setNow] = useState(() => Date.now());
    const [busy, setBusy] = useState('');
    const [notice, setNotice] = useState('');
    const [confirmEnd, setConfirmEnd] = useState(false);
    const noticeTimer = useRef(null);

    const flash = useCallback((msg) => {
        setNotice(msg);
        clearTimeout(noticeTimer.current);
        noticeTimer.current = setTimeout(() => setNotice(''), 3500);
    }, []);

    const applySnapshot = useCallback((r) => {
        setGameState(r.gameState || 'LOBBY');
        setPlayers(r.players || []);
        if (r.settings) setSettings(s => ({ ...s, ...r.settings }));
        setRound({ current: r.currentRound || 0, total: r.totalRounds || 0 });
        setDrawerName(r.drawerName || '');
        setRoundTiming(r.gameState === 'PLAYING' && r.roundStartTime
            ? { start: r.roundStartTime, duration: r.timePerRound } : null);
        setGuessed(0);
        if (r.gameState === 'ROUND_END' && r.roundEnd) {
            setLastWord(r.roundEnd.word?.word || '');
            setNextAt(r.nextRoundAt || null);
        }
    }, []);

    // Connexion + reprise après coupure (veille du téléphone, wifi du bar…)
    useEffect(() => {
        if (!roomCode || !token) return; // lien incomplet : géré au rendu
        sessionStorage.setItem(`${TOKEN_KEY}-${roomCode}`, token);

        const join = () => {
            socket.emit('draw-join-remote', { roomCode, token }, (r) => {
                if (!r || r.error) {
                    setStatus('error');
                    setError(r?.error || 'Connexion impossible.');
                    return;
                }
                setStatus('ok');
                applySnapshot(r);
            });
        };
        if (socket.connected) join();
        socket.on('connect', join);
        socket.emit('draw-get-categories', {}, (r) => { if (r?.categories) setCategories(sortCategories(r.categories)); });
        return () => socket.off('connect', join);
    }, [roomCode, token, applySnapshot]);

    // Événements de la partie
    useEffect(() => {
        const onPlayers = (list) => setPlayers(list || []);
        const onSettings = (d) => setSettings(s => ({
            roundsPerPlayer: d.roundsPerPlayer ?? s.roundsPerPlayer,
            timePerRound: d.timePerRound ?? s.timePerRound,
            categories: Array.isArray(d.categories) && d.categories.length ? d.categories : s.categories,
        }));
        const onRoundStart = (d) => {
            setGameState('PLAYING');
            setRound({ current: d.round, total: d.totalRounds });
            setDrawerName(d.drawerName || '');
            setRoundTiming(d.roundStartTime ? { start: d.roundStartTime, duration: d.timePerRound } : null);
            setGuessed(0);
            setConfirmEnd(false);
        };
        const onGuessed = () => setGuessed(g => g + 1);
        const onRoundEnded = (d) => {
            setGameState('ROUND_END');
            setLastWord(d?.word?.word || '');
            setNextAt(d?.nextRoundAt || null);
            setConfirmEnd(false);
        };
        const onGameOver = () => { setGameState('GAME_END'); setNextAt(null); };
        const onRestarted = () => { setGameState('LOBBY'); setRound({ current: 0, total: 0 }); };
        const onHostGone = () => {
            setStatus('error');
            setError('La TV a fermé le salon. Relance Draw Me sur la TV puis rescanne le QR.');
        };

        socket.on('draw-player-joined', onPlayers);
        socket.on('draw-player-left', onPlayers);
        socket.on('draw-settings-updated', onSettings);
        socket.on('draw-game-started', onRoundStart);
        socket.on('draw-next-round', onRoundStart);
        socket.on('draw-player-guessed', onGuessed);
        socket.on('draw-round-ended', onRoundEnded);
        socket.on('draw-game-over', onGameOver);
        socket.on('draw-game-restarted', onRestarted);
        socket.on('draw-host-disconnected', onHostGone);
        return () => {
            socket.off('draw-player-joined', onPlayers);
            socket.off('draw-player-left', onPlayers);
            socket.off('draw-settings-updated', onSettings);
            socket.off('draw-game-started', onRoundStart);
            socket.off('draw-next-round', onRoundStart);
            socket.off('draw-player-guessed', onGuessed);
            socket.off('draw-round-ended', onRoundEnded);
            socket.off('draw-game-over', onGameOver);
            socket.off('draw-game-restarted', onRestarted);
            socket.off('draw-host-disconnected', onHostGone);
        };
    }, []);

    // Horloge pour le chrono et le décompte entre manches
    useEffect(() => {
        if (gameState !== 'PLAYING' && gameState !== 'ROUND_END') return;
        const id = setInterval(() => setNow(Date.now()), 500);
        return () => clearInterval(id);
    }, [gameState]);

    useEffect(() => {
        document.body.classList.add('draw-neon');
        return () => {
            document.body.classList.remove('draw-neon');
            clearTimeout(noticeTimer.current);
        };
    }, []);

    const pushSettings = (patch) => {
        const next = { ...settings, ...patch };
        setSettings(next);
        socket.emit('draw-update-settings', { roomCode, settings: next });
    };

    const toggleCategory = (key) => {
        // Thèmes disparus de la base (ex. thèmes retirés) : ignorés
        const current = settings.categories.filter(c => c !== 'all' && (!categories.length || categories.includes(c)));
        const next = current.includes(key) ? current.filter(c => c !== key) : [...current, key];
        pushSettings({ categories: next.length ? next : ['all'] });
    };

    const command = (event, label, payload = {}) => {
        if (busy) return;
        setBusy(event);
        let done = false;
        const t = setTimeout(() => { if (!done) { done = true; setBusy(''); flash('Pas de réponse du serveur, réessaie.'); } }, 6000);
        socket.emit(event, { roomCode, ...payload }, (r) => {
            if (done) return;
            done = true;
            clearTimeout(t);
            setBusy('');
            if (r?.error) flash(r.error === 'Not authorized' ? 'Télécommande déconnectée, rescanne le QR.' : r.error);
            else if (label) { flash(label); navigator.vibrate?.(15); }
        });
    };

    // ── Rendu ──────────────────────────────────────────────────────────
    const header = (
        <header className="flex items-center justify-between gap-3">
            <div className="dr-logo text-lg">
                <span className="dr-logo-mark w-9 h-9" style={{ background: 'var(--dr-pink)', boxShadow: 'none' }}>
                    <span className="material-symbols-outlined text-lg">settings_remote</span>
                </span>
                <span className="flex flex-col leading-none">
                    <span>DRAW <span className="accent">ME</span></span>
                    <span className="text-[11px] font-semibold normal-case tracking-normal text-[color:var(--dr-muted)] mt-1">Télécommande</span>
                </span>
            </div>
            {roomCode && <span className="dr-mono text-sm font-bold px-3 py-1.5 rounded-lg bg-white/5 border border-[color:var(--dr-line-2)]">{roomCode}</span>}
        </header>
    );

    const linkMissing = !roomCode || !token;
    if (linkMissing || status !== 'ok') {
        return (
            <div className="dr-app min-h-dvh flex flex-col p-5 gap-6">
                {header}
                <div className="flex-1 flex flex-col items-center justify-center text-center gap-4">
                    {!linkMissing && status === 'connecting' ? (
                        <>
                            <span className="material-symbols-outlined text-3xl animate-spin text-[color:var(--dr-muted)]" style={{ animationDuration: '1.5s' }}>progress_activity</span>
                            <p className="text-[color:var(--dr-muted)]">Connexion à la TV…</p>
                        </>
                    ) : (
                        <>
                            <span className="material-symbols-outlined text-4xl text-[color:var(--dr-red)]">link_off</span>
                            <p className="max-w-[32ch] text-[color:var(--dr-text)]">
                                {linkMissing ? 'Lien incomplet. Scanne le QR code « Télécommande » affiché sur la TV.' : error}
                            </p>
                            <button onClick={() => navigate('/')} className="dr-btn dr-btn-ghost">Accueil</button>
                        </>
                    )}
                </div>
            </div>
        );
    }

    // « Tous » aussi quand aucun thème choisi n'existe encore (le serveur tire alors dans tous)
        const allThemes = settings.categories.includes('all')
            || (categories.length > 0 && !settings.categories.some(c => categories.includes(c)));
    const canStart = players.length >= 2;
    const remaining = roundTiming ? Math.max(0, Math.ceil((roundTiming.start + roundTiming.duration * 1000 - now) / 1000)) : null;
    const nextIn = nextAt ? Math.max(0, Math.ceil((nextAt - now) / 1000)) : null;
    const guessersTotal = Math.max(0, players.filter(p => !p.disconnected).length - 1);

    return (
        <div className="dr-app min-h-dvh flex flex-col p-4 gap-4">
            {header}

            {notice && (
                <div className="fixed top-3 inset-x-3 z-50 dr-pop text-center text-sm font-semibold px-4 py-3 rounded-xl bg-[color:var(--dr-surface-3)] border border-[color:var(--dr-line-2)]" role="status">
                    {notice}
                </div>
            )}

            {gameState === 'LOBBY' && (
                <>
                    <section className="dr-card p-4 flex flex-col gap-3">
                        <div className="flex items-baseline justify-between">
                            <h2 className="dr-h text-lg">Joueurs</h2>
                            <span className="text-sm text-[color:var(--dr-muted)]">{players.length} connecté{players.length > 1 ? 's' : ''}</span>
                        </div>
                        {players.length === 0 ? (
                            <p className="text-sm text-[color:var(--dr-muted)]">Les joueurs scannent le QR code de la TV pour rejoindre.</p>
                        ) : (
                            <div className="flex flex-wrap gap-1.5">
                                {players.map(p => (
                                    <span key={p.id} className={`inline-flex items-center gap-1.5 text-sm font-medium px-2.5 py-1 rounded-full bg-white/5 border border-[color:var(--dr-line)] ${p.disconnected ? 'opacity-40' : ''}`}>
                                        <span>{p.avatar && !p.avatar.startsWith('/') ? p.avatar : '👤'}</span>{p.name}
                                    </span>
                                ))}
                            </div>
                        )}
                    </section>

                    <section className="dr-card p-4 flex flex-col gap-4">
                        <h2 className="dr-h text-lg">Réglages</h2>
                        <div className="flex items-center justify-between gap-3">
                            <span className="dr-label">Manches par joueur</span>
                            <div className="dr-stepper">
                                <button onClick={() => pushSettings({ roundsPerPlayer: Math.max(1, settings.roundsPerPlayer - 1) })} disabled={settings.roundsPerPlayer <= 1} aria-label="Moins de manches">−</button>
                                <output className="dr-mono">{settings.roundsPerPlayer}</output>
                                <button onClick={() => pushSettings({ roundsPerPlayer: Math.min(5, settings.roundsPerPlayer + 1) })} disabled={settings.roundsPerPlayer >= 5} aria-label="Plus de manches">+</button>
                            </div>
                        </div>
                        <div className="flex items-center justify-between gap-3">
                            <span className="dr-label">Temps pour dessiner</span>
                            <div className="dr-stepper">
                                <button onClick={() => pushSettings({ timePerRound: Math.max(30, settings.timePerRound - 15) })} disabled={settings.timePerRound <= 30} aria-label="Moins de temps">−</button>
                                <output className="dr-mono">{settings.timePerRound}s</output>
                                <button onClick={() => pushSettings({ timePerRound: Math.min(180, settings.timePerRound + 15) })} disabled={settings.timePerRound >= 180} aria-label="Plus de temps">+</button>
                            </div>
                        </div>
                        {categories.length > 0 && (
                            <div className="flex flex-col gap-2">
                                <span className="dr-label">Thèmes des mots</span>
                                <div className="flex flex-wrap gap-1.5">
                                    <button onClick={() => pushSettings({ categories: ['all'] })} className={`dr-pill ${allThemes ? 'dr-pill-active' : ''}`} aria-pressed={allThemes}>🎲 Tous</button>
                                    {categories.map(key => {
                                        const on = !allThemes && settings.categories.includes(key);
                                        return (
                                            <button key={key} onClick={() => toggleCategory(key)} className={`dr-pill ${on ? 'dr-pill-active' : ''}`} aria-pressed={on}>
                                                {CATEGORY_LABELS[key] || key}
                                            </button>
                                        );
                                    })}
                                </div>
                            </div>
                        )}
                    </section>

                    <div className="mt-auto sticky bottom-4">
                        <button onClick={() => command('draw-start-game', 'Partie lancée', { settings })} disabled={!canStart || !!busy} className="dr-btn dr-btn-primary dr-start">
                            <span className="material-symbols-outlined">play_arrow</span>
                            {busy === 'draw-start-game' ? 'Lancement…' : canStart ? 'Lancer la partie' : `Encore ${2 - players.length} joueur${2 - players.length > 1 ? 's' : ''}`}
                        </button>
                    </div>
                </>
            )}

            {gameState === 'PLAYING' && (
                <>
                    <section className="dr-card p-5 flex flex-col items-center text-center gap-2">
                        <span className="dr-label">Manche {round.current}/{round.total}</span>
                        <p className="dr-h text-2xl"><span className="text-[color:var(--dr-pink)]">{drawerName}</span> dessine</p>
                        <div className="flex items-center gap-6 mt-2">
                            <div className="flex flex-col items-center">
                                <span className="dr-mono text-4xl font-bold">{remaining ?? '–'}</span>
                                <span className="text-xs text-[color:var(--dr-muted)]">secondes</span>
                            </div>
                            <div className="flex flex-col items-center">
                                <span className="dr-mono text-4xl font-bold text-[color:var(--dr-lime)]">{guessed}<span className="text-[color:var(--dr-dim)] text-2xl">/{guessersTotal}</span></span>
                                <span className="text-xs text-[color:var(--dr-muted)]">ont trouvé</span>
                            </div>
                        </div>
                    </section>
                    <p className="text-sm text-center text-[color:var(--dr-muted)] px-4">La manche s'arrête seule au chrono ou quand tout le monde a trouvé.</p>
                    <div className="mt-auto sticky bottom-4">
                        {confirmEnd ? (
                            <div className="flex gap-2">
                                <button onClick={() => setConfirmEnd(false)} className="dr-btn dr-btn-ghost flex-1 min-h-[56px]">Annuler</button>
                                <button onClick={() => { setConfirmEnd(false); command('draw-end-round', 'Manche terminée'); }} className="dr-btn dr-btn-danger flex-[2] min-h-[56px]">
                                    Révéler le mot maintenant
                                </button>
                            </div>
                        ) : (
                            <button onClick={() => setConfirmEnd(true)} disabled={!!busy} className="dr-btn dr-btn-ghost w-full min-h-[56px]">
                                <span className="material-symbols-outlined">stop_circle</span> Terminer la manche
                            </button>
                        )}
                    </div>
                </>
            )}

            {gameState === 'ROUND_END' && (
                <>
                    <section className="dr-card p-5 flex flex-col items-center text-center gap-2">
                        <span className="dr-label">Le mot était</span>
                        <p className="dr-h text-3xl break-words" style={{ color: "var(--dr-pink)" }}>{lastWord}</p>
                        {nextIn !== null && (
                            <p className="text-sm text-[color:var(--dr-muted)] mt-2">
                                {round.current >= round.total ? 'Podium' : 'Manche suivante'} dans <span className="dr-mono font-bold text-[color:var(--dr-text)]">{nextIn}s</span>
                            </p>
                        )}
                    </section>
                    <div className="mt-auto sticky bottom-4">
                        <button onClick={() => command('draw-next-round', '')} disabled={!!busy} className="dr-btn dr-btn-primary dr-start">
                            <span className="material-symbols-outlined">skip_next</span>
                            {round.current >= round.total ? 'Voir le podium' : 'Passer maintenant'}
                        </button>
                    </div>
                </>
            )}

            {gameState === 'GAME_END' && (
                <>
                    <section className="dr-card p-5 flex flex-col items-center text-center gap-2">
                        <span className="text-4xl">🏆</span>
                        <p className="dr-h text-2xl">Partie terminée</p>
                        <p className="text-sm text-[color:var(--dr-muted)]">Le podium est affiché sur la TV.</p>
                    </section>
                    <div className="mt-auto sticky bottom-4">
                        <button onClick={() => command('draw-restart-game', 'Retour au salon')} disabled={!!busy} className="dr-btn dr-btn-primary dr-start">
                            <span className="material-symbols-outlined">replay</span> Rejouer avec les mêmes joueurs
                        </button>
                    </div>
                </>
            )}
        </div>
    );
}

export default DrawRemoteView;
