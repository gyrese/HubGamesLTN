/**
 * Mot à deviner, masqué : une case par lettre, les espaces séparent les mots,
 * les lettres révélées en indice apparaissent dans leur case.
 * `mask` vient du serveur (« ___ _____ », lettres révélées en majuscules).
 */
// size : 'sm' (téléphone), 'lg' (écran moyen), 'tv' (suit la hauteur de l'écran).
function WordMask({ mask, size = 'sm' }) {
    if (!mask) return null;
    const tv = size === 'tv';
    const lg = size === 'lg' || tv;
    const slotW = tv ? 'clamp(20px, 3.4vh, 44px)' : lg ? 26 : 13;
    const glyph = tv ? { fontSize: 'clamp(22px, 3.6vh, 46px)' } : undefined;
    const words = mask.split(' ');

    return (
        <div className={`flex flex-wrap items-end justify-center ${lg ? 'gap-x-5 gap-y-2' : 'gap-x-2.5 gap-y-1'}`}
            aria-label={`Mot de ${mask.replace(/[^_\p{L}\p{N}]/gu, '').length} lettres`}>
            {words.map((w, wi) => (
                <div key={wi} className={`flex items-end ${lg ? 'gap-1.5' : 'gap-[3px]'}`}>
                    {Array.from(w).map((ch, ci) => {
                        const hidden = ch === '_';
                        const isLetter = /[\p{L}\p{N}]/u.test(ch);
                        if (!hidden && !isLetter) {
                            return <span key={ci} className={`dr-mono font-bold ${lg ? 'text-2xl' : 'text-sm'} text-[color:var(--dr-muted)]`}>{ch}</span>;
                        }
                        return (
                            <span key={ci} className="flex flex-col items-center" style={{ width: slotW }}>
                                <span className={`dr-mono font-bold leading-none ${tv ? '' : lg ? 'text-3xl' : 'text-[15px]'} ${hidden ? 'opacity-0' : 'text-[color:var(--dr-amber)]'}`}
                                    style={glyph}>
                                    {hidden ? '·' : ch}
                                </span>
                                <span className="dr-blank mt-1" style={{ width: '100%', height: lg ? 4 : 3 }} />
                            </span>
                        );
                    })}
                </div>
            ))}
        </div>
    );
}

export default WordMask;
