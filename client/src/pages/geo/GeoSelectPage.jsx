import { useNavigate } from 'react-router-dom';
import '../../components/Geo/GeoPremium.css';

function GeoSelectPage() {
    const navigate = useNavigate();

    return (
        <div className="gp-root gp-select select-none">
            <main className="gp-select-inner">
                <div className="gp-logo-tile">
                    <img src="/logo-geotrackr.png" alt="" />
                </div>

                <h1 className="gp-display gp-title">
                    Geo<em>Trackr</em>
                </h1>
                <p className="gp-lead">Explorez le monde et testez votre sens de l'orientation.</p>

                <div className="gp-stack">
                    <button className="gp-btn gp-btn-primary gp-btn-lg" onClick={() => navigate('/geo/host')}>
                        <span className="material-symbols-outlined gp-btn-accent" aria-hidden="true">groups</span>
                        Créer une partie
                    </button>
                    <button className="gp-btn gp-btn-secondary gp-btn-lg" onClick={() => navigate('/geo/play')}>
                        <span className="material-symbols-outlined" aria-hidden="true">person</span>
                        Rejoindre une partie
                    </button>
                </div>

                <button className="gp-btn gp-btn-ghost gp-back" onClick={() => navigate('/')}>
                    <span className="material-symbols-outlined" aria-hidden="true">arrow_back</span>
                    Retour au menu principal
                </button>
            </main>
        </div>
    );
}

export default GeoSelectPage;
