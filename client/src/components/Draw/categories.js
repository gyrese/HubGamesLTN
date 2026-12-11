// Libellés des thèmes de mots (clé = categoryKey en base). Partagé TV / télécommande.
export const CATEGORY_LABELS = {
    bar_soiree: '🍻 Soirée & bar',
    jeux_video: '🎮 Jeux vidéo',
    movies: '🎬 Films cultes',
    series: '📺 Séries',
    super_heros: '🦸 Héros & vilains',
    anime: '🍥 Anime & manga',
    internet: '📱 Internet & memes',
    geek: '🐉 Culture geek',
    expressions: '😂 Expressions',
    celebrities: '⭐ Célébrités',
    disney: '🏰 Disney',
};

// Ordre d'affichage : thèmes connus d'abord, puis ceux ajoutés via l'admin.
export const sortCategories = (keys = []) => {
    const order = Object.keys(CATEGORY_LABELS);
    return [...keys].sort((a, b) => {
        const ia = order.indexOf(a), ib = order.indexOf(b);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
    });
};
