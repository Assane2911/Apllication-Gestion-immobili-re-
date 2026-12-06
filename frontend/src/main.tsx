import './instrument'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
// Polices servies par nous : les charger depuis les serveurs de Google enverrait l'adresse IP de chaque visiteur à
// Google avant tout consentement (voir src/rgpd/polices.test.ts). Titres et texte : Archivo ; libellés techniques : DM Mono (index.css).
// Seules les graisses utilisées sont embarquées (chacune pèse environ 14 Ko) : la liste et ses raisons sont dans polices.test.ts.
import '@fontsource/archivo/400.css'
import '@fontsource/archivo/600.css'
import '@fontsource/archivo/700.css'
import '@fontsource/dm-mono/500.css'
import './index.css'
import { i18nPret } from './i18n'
import App from './App.tsx'
import { appliquerInterrupteurTraficInterne } from './utils/analytics'
import { gererTitreStatique } from './utils/entetesStatiques'
import { installerRechargementAutomatique } from './utils/rechargementApresDeploiement'

// Le thème sombre n'existe plus : on oublie le réglage mémorisé par les anciennes versions.
try {
  localStorage.removeItem('theme')
} catch {
  // stockage indisponible : sans importance
}

// `?trafic_interne=1` marque ce navigateur comme trafic interne (écarté des statistiques) ; voir utils/analytics.ts.
appliquerInterrupteurTraficInterne()

// Onglet resté ouvert pendant un déploiement : les fichiers qu'il réclame n'existent plus, on recharge (une fois).
installerRechargementAutomatique()

// Le <title> d'index.html ne doit pas rester à côté de celui de la page (deux langues pour une seule page).
gererTitreStatique()

// La langue mémorisée du visiteur (autre que le français) se charge avant le premier affichage.
i18nPret.then(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
})
