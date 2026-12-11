/**
 * Draw Me — partie complète et cas difficiles d'une soirée réelle :
 * téléphone en veille, homonymes, hôte qui recharge, joueur expulsé.
 *
 * Le dictionnaire est remplacé par une liste fixe : le test ne dépend pas de
 * la base SQLite et reste déterministe.
 */
const path = require('path');

// Stub du dictionnaire AVANT de charger le gestionnaire
const WORDS = [
    { word: 'Roi Lion', category: 'Films Disney', hint: '' },
    { word: 'Girafe', category: 'Animaux', hint: '' },
    { word: 'Tour Eiffel', category: 'Lieux', hint: '' },
    { word: 'Pompier', category: 'Métiers', hint: '' },
    { word: 'Banane', category: 'Objets', hint: '' },
    { word: 'Skateboard', category: 'Sports', hint: '' },
    { word: 'Château', category: 'Lieux', hint: '' },
    { word: 'Pirate', category: 'Métiers', hint: '' }
];
require.cache[require.resolve('../drawWords')] = {
    id: 'drawWords-stub', filename: 'drawWords-stub', loaded: true,
    exports: {
        getRandomWord: async (_cats, exclude = []) => WORDS.find(w => !exclude.includes(w.word)) || WORDS[0],
        getCategories: async () => ['animals', 'places']
    }
};

const { startServer, connect, once, maybe, emit, wait, closeAll, ok, section, report } = require('./harness');
const ioc = require(path.join(__dirname, '../../client/node_modules/socket.io-client'));
const ctrl = require('../controllers/drawController');
const mgr = require('../drawGameManager');

async function connectAs(port, clientId) {
    const s = ioc(`http://localhost:${port}`, { transports: ['websocket'], forceNew: true, reconnection: false, auth: { clientId } });
    await once(s, 'connect');
    return s;
}

(async () => {
    const server = await startServer([ctrl]);
    const extra = [];
    try {
        section('Salon et homonymes');
        const host = await connect(server.port);
        const { roomCode } = await emit(host, 'draw-create-room', { settings: { roundsPerPlayer: 1, timePerRound: 9999, categories: 'pas-un-tableau' } });
        const room = mgr.getRoom(roomCode);
        ok('salon créé', !!room);
        ok('réglages bornés (temps ≤ 240s)', room.timePerRound === 240);

        const names = ['Alice', 'Bob', 'Carla'];
        const players = {};
        for (const n of names) {
            const s = await connectAs(server.port, `dev-${n}`);
            extra.push(s);
            const r = await emit(s, 'draw-join-room', { roomCode, playerName: n, avatar: '/a.webp' });
            ok(`${n} rejoint`, r.success === true);
            players[n] = s;
        }

        const intruder = await connectAs(server.port, 'dev-intrus');
        extra.push(intruder);
        const dup = await emit(intruder, 'draw-join-room', { roomCode, playerName: 'alice', avatar: '/b.webp' });
        ok('homonyme refusé tant que le premier est connecté', dup.error === 'Ce pseudo est déjà pris dans ce salon');
        ok('aucun clientId exposé aux autres', mgr.getPlayersInRoom(roomCode).every(p => p.clientId === undefined));

        section('Télécommande protégée par jeton');
        const created = await emit(host, 'draw-create-room', {});
        ok('jeton de télécommande remis à l\'hôte', typeof created.remoteToken === 'string' && created.remoteToken.length >= 10);
        const remoteRoom = created.roomCode;
        const remote = await connectAs(server.port, 'dev-remote');
        extra.push(remote);
        const bad = await emit(remote, 'draw-join-remote', { roomCode: remoteRoom });
        ok('télécommande sans jeton refusée', !!bad.error);
        const forged = await emit(remote, 'draw-join-remote', { roomCode: remoteRoom, token: 'faux-jeton' });
        ok('télécommande avec faux jeton refusée', !!forged.error);
        const denied = await emit(remote, 'draw-start-game', { roomCode: remoteRoom });
        ok('commande refusée sans jeton', !!denied.error);
        const goodRemote = await emit(remote, 'draw-join-remote', { roomCode: remoteRoom, token: created.remoteToken });
        ok('télécommande avec le bon jeton acceptée', goodRemote.success === true && goodRemote.gameState === 'LOBBY');
        ok('la télécommande ne reçoit pas de mot', goodRemote.myWord == null);
        const syncP = once(host, 'draw-settings-updated');
        remote.emit('draw-update-settings', { roomCode: remoteRoom, settings: { roundsPerPlayer: 3, timePerRound: 45 } });
        const synced = await syncP;
        ok('réglages de la télécommande relayés à la TV', synced.roundsPerPlayer === 3 && synced.timePerRound === 45);
        const reco = await emit(host, 'draw-host-reconnect', { roomCode: remoteRoom });
        ok('jeton redonné à l\'hôte rechargé', reco.remoteToken === created.remoteToken);
        await emit(host, 'draw-host-reconnect', { roomCode }); // l'hôte reprend le salon principal

        section('Lancement et mot masqué');
        const startedP = once(players.Alice, 'draw-game-started');
        const wordP = Promise.race(names.map(n => once(players[n], 'draw-your-word').then(w => ({ n, w }))));
        const start = await emit(host, 'draw-start-game', { roomCode, settings: { timePerRound: 60, roundsPerPlayer: 1 } });
        ok('partie lancée', start.success === true);
        const started = await startedP;
        const { n: drawerName, w: yourWord } = await wordP;
        ok('masque avec espace conservé', started.wordMask === '___ ____', started.wordMask);
        ok('le mot ne part qu\'au dessinateur', yourWord.word === 'Roi Lion' && room.players.get(started.drawerId).name === drawerName);
        ok('3 manches prévues', started.totalRounds === 3);

        const again = await emit(host, 'draw-start-game', { roomCode });
        ok('double lancement refusé', !!again.error);

        section('Indices');
        const mask1 = mgr.revealHint(room);
        ok('une lettre révélée', mask1 && (mask1.match(/_/g) || []).length === 6, mask1);
        mgr.revealHint(room);
        ok('jamais plus de 2 indices', mgr.revealHint(room) === null);

        section('Devinettes');
        const guessers = names.filter(n => n !== drawerName);
        const drawer = players[drawerName];
        drawer.emit('draw-stroke', { roomCode, stroke: { id: 's1', color: '#000', size: 8, points: [{ x: .1, y: .1 }, { x: .5, y: .5 }] } });
        await wait(50);
        ok('trait stocké', room.canvasHistory.length === 1);

        const wrongFeedP = once(host, 'draw-incorrect-guess');
        const wrong = await emit(players[guessers[0]], 'draw-submit-guess', { roomCode, guess: 'chat' });
        ok('mauvaise réponse signalée', wrong.correct === false);
        ok('mauvaise réponse affichée sur la TV', (await wrongFeedP).guess === 'chat');

        const close = await emit(players[guessers[0]], 'draw-submit-guess', { roomCode, guess: 'roi lio' });
        ok('réponse proche détectée', close.closeMatch === true);

        const good = await emit(players[guessers[0]], 'draw-submit-guess', { roomCode, guess: 'ROI-LION' });
        ok('bonne réponse (casse/tirets ignorés)', good.correct === true && good.word === 'Roi Lion');
        ok('points de vitesse', good.points > 100 && good.points <= 200);

        section('Dessinateur en veille : la manche l\'attend');
        const awayP = once(host, 'draw-drawer-away');
        drawer.close();
        await awayP;
        ok('manche toujours en cours', room.gameState === 'PLAYING');
        const back = await connectAs(server.port, `dev-${drawerName}`);
        extra.push(back);
        players[drawerName] = back;
        const rejoin = await emit(back, 'draw-join-room', { roomCode, playerName: drawerName, avatar: '/a.webp' });
        ok('reconnexion du dessinateur', rejoin.reconnected === true);
        ok('il redevient dessinateur', rejoin.isDrawer === true && room.currentDrawerId === back.id);
        ok('il retrouve son mot', rejoin.myWord?.word === 'Roi Lion');
        ok('il retrouve son dessin', rejoin.canvasHistory.length === 1);
        ok('il garde ses manches', room.drawQueue.length === 3 && room.drawQueue.includes(back.id));
        ok('minuteur de grâce annulé', !room.timers.drawerGrace);

        section('Tout le monde a trouvé → fin de manche serveur');
        const endedP = once(host, 'draw-round-ended');
        await emit(players[guessers[1]], 'draw-submit-guess', { roomCode, guess: 'roi lion' });
        const ended = await endedP;
        ok('manche terminée sans l\'hôte', room.gameState === 'ROUND_END');
        ok('gains de manche calculés', ended.results.find(r => r.name === guessers[0]).roundPoints === good.points);
        ok('le dessinateur gagne des points', ended.results.find(r => r.wasDrawer).roundPoints > 0);
        ok('horodatage de la manche suivante', ended.nextRoundAt > Date.now());

        section('Hôte qui recharge pendant la fin de manche');
        const host2 = await connect(server.port);
        const hr = await emit(host2, 'draw-host-reconnect', { roomCode });
        ok('reprise en ROUND_END', hr.gameState === 'ROUND_END' && hr.roundEnd?.word?.word === 'Roi Lion');
        ok('le mot reste caché en PLAYING côté hôte', hr.myWord === null);

        section('Double « suivant » : une seule manche passée');
        const [n1, n2] = await Promise.all([
            emit(host2, 'draw-next-round', { roomCode }),
            emit(host2, 'draw-next-round', { roomCode })
        ]);
        ok('un seul passage', [n1, n2].filter(r => r.success).length === 1);
        ok('manche 2', room.currentRound === 2 && room.gameState === 'PLAYING');

        section('Dessinateur absent → son tour est sauté');
        const d2 = room.players.get(room.currentDrawerId).name;
        const next3 = room.drawQueue[2];
        const n3 = room.players.get(next3).name;
        players[n3].close();
        await wait(150);
        const endP2 = once(host2, 'draw-round-ended');
        await emit(host2, 'draw-end-round', { roomCode });
        await endP2;
        const overP = once(host2, 'draw-game-over');
        await emit(host2, 'draw-next-round', { roomCode });
        const over = await overP;
        ok(`tour de ${n3} (absent) sauté → podium`, room.gameState === 'GAME_END' && room.totalRounds === 2);
        ok('podium complet', over.results.length === 3 && over.awards.length >= 1, d2);

        section('Relance');
        const rs = await emit(host2, 'draw-restart-game', { roomCode });
        ok('relance OK', rs.success === true);
        ok('l\'absent est retiré du salon', !Array.from(room.players.values()).some(p => p.name === n3));
        ok('scores remis à zéro', Array.from(room.players.values()).every(p => p.score === 0));

        section('Enchaînement automatique sans hôte');
        const auto = await emit(host2, 'draw-start-game', { roomCode, settings: { roundsPerPlayer: 1, timePerRound: 60 } });
        ok('2e partie lancée', auto.success === true);
        await emit(host2, 'draw-end-round', { roomCode });
        const watcher = players[names.find(n => n !== n3)];
        const nextP = once(watcher, 'draw-next-round', 12000);
        host2.close();
        const nxt = await nextP.catch(() => null);
        ok('manche suivante lancée par le serveur', !!nxt && room.currentRound === 2);
    } catch (e) {
        ok(`exception : ${e.message}`, false);
    } finally {
        extra.forEach(s => { try { s.close(); } catch { /* */ } });
        closeAll();
        for (const code of [...mgr.rooms.keys()]) mgr.deleteRoom(code);
        await server.close();
        process.exit(report() ? 0 : 1);
    }
})();
