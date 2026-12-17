// Consentement + Google Analytics 4 sur toutes les pages HTML du site.
// - Remplace l'ancien bloc GA4 (qui chargeait GA immédiatement) par un chargement conditionnel.
// - Ajoute <script src="/js/consent.js"> dans le <head> (idempotent).
// - Écrit js/consent.js (bannière + chargement de GA4 après acceptation).
// Usage : GA4_ID=G-XXXXXXX node scripts/ajouter-ga4.js [--dry-run]
const fs = require('fs');
const path = require('path');

const id = process.env.GA4_ID || '';
if (!/^G-[A-Z0-9]{6,}$/.test(id)) {
  console.error('GA4_ID invalide (format attendu : G-XXXXXXXXXX)'); process.exit(1);
}
const dryRun = process.argv.includes('--dry-run');
const racine = path.join(__dirname, '..');

const TAG = '<script src="/js/consent.js" defer></script>';

// Ancien bloc (version précédente) : gtag chargé immédiatement, à retirer.
const ancienBloc = /\s*<!-- Google Analytics 4 -->\s*<script async src="https:\/\/www\.googletagmanager\.com\/gtag\/js\?id=G-[A-Z0-9]+"><\/script>\s*<script>[\s\S]*?<\/script>/;

const consentJs = `/* Bannière de consentement + Google Analytics 4 (généré par scripts/ajouter-ga4.js) */
(function () {
  var GA_ID = '${id}';
  var CLE = 'albexia:consent';

  function chargerGA() {
    if (window.__ga4Charge) return;
    window.__ga4Charge = true;
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    gtag('js', new Date());
    gtag('config', GA_ID);
    var s = document.createElement('script');
    s.async = true;
    s.src = 'https://www.googletagmanager.com/gtag/js?id=' + GA_ID;
    document.head.appendChild(s);
  }

  function enregistrer(valeur) {
    try { localStorage.setItem(CLE, valeur); } catch (e) {}
  }

  function styles() {
    var st = document.createElement('style');
    st.textContent =
      '#albexia-consent{position:fixed;left:0;right:0;bottom:0;z-index:9999;display:flex;justify-content:center;' +
      'padding:0 10px 10px;pointer-events:none;font-family:Inter,system-ui,sans-serif}' +
      '#albexia-consent .ac-carte{pointer-events:auto;position:relative;width:100%;max-width:400px;box-sizing:border-box;' +
      'margin-top:22px;padding:12px 14px;background:#fff;color:#1a1a1a;border-radius:14px;box-shadow:0 2px 10px rgba(0,0,0,.12)}' +
      '#albexia-consent .ac-biscuit{position:absolute;top:-22px;right:14px;width:44px;height:44px}' +
      '#albexia-consent h2{margin:0 0 2px;font-size:15px;font-weight:700;padding-right:54px}' +
      '#albexia-consent p{margin:0 0 10px;font-size:13px;line-height:1.4;color:#555}' +
      '#albexia-consent .ac-btns{display:flex;gap:8px}' +
      '#albexia-consent button.ac-b{flex:1;padding:8px 0;border-radius:999px;font:600 14px Inter,system-ui,sans-serif;cursor:pointer;border:1.5px solid #1a1a1a}' +
      '#albexia-consent .ac-accepter{background:#d6336c;border-color:#d6336c;color:#fff}' +
      '#albexia-consent .ac-refuser{background:#fff;color:#1a1a1a}' +
      '#albexia-consent .ac-oeil{transform-box:fill-box;transform-origin:center;animation:ac-clin 4.5s infinite}' +
      '@keyframes ac-clin{0%,92%,100%{transform:scaleY(1)}95%{transform:scaleY(.1)}}' +
      '@media (prefers-reduced-motion: reduce){#albexia-consent .ac-oeil{animation:none}}' +
      '@media (prefers-color-scheme: dark){#albexia-consent .ac-carte{background:#1c1c1e;color:#f2f2f2}' +
      '#albexia-consent p{color:#c8c8c8}#albexia-consent .ac-refuser{background:#1c1c1e;color:#f2f2f2;border-color:#f2f2f2}}';
    document.head.appendChild(st);
  }

  var BISCUIT = '<svg class="ac-biscuit" viewBox="0 0 64 64" aria-hidden="true">' +
    '<circle cx="32" cy="32" r="30" fill="#D9955A"/>' +
    '<circle cx="20" cy="20" r="4" fill="#7A4420"/><circle cx="46" cy="18" r="3" fill="#7A4420"/>' +
    '<circle cx="48" cy="40" r="4" fill="#7A4420"/><circle cx="18" cy="44" r="3" fill="#7A4420"/>' +
    '<g class="ac-oeil"><circle cx="24" cy="29" r="5.5" fill="#fff"/><circle cx="25" cy="30" r="2.6" fill="#1a1a1a"/></g>' +
    '<g class="ac-oeil"><circle cx="40" cy="29" r="5.5" fill="#fff"/><circle cx="41" cy="30" r="2.6" fill="#1a1a1a"/></g>' +
    '<path d="M24 41 Q32 48 40 41" stroke="#1a1a1a" stroke-width="2.5" fill="none" stroke-linecap="round"/>' +
    '</svg>';

  var TEXTES = {
    fr: { titre: "Un petit cookie ?", texte: "Albexia mesure sa fréquentation avec Google Analytics. Rien de plus.", refuser: "Refuser", accepter: "Accepter" },
    en: { titre: "A little cookie?", texte: "Albexia measures its traffic with Google Analytics. Nothing more.", refuser: "Decline", accepter: "Accept" },
    es: { titre: "¿Una galletita?", texte: "Albexia mide su audiencia con Google Analytics. Nada más.", refuser: "Rechazar", accepter: "Aceptar" }
  };

  // Même logique que detecterLangue() de i18n.js : langue de la page si elle est
  // statique, sinon choix du visiteur (albexia_langue), sinon langue du navigateur.
  function langueVisiteur() {
    // 1) Choix explicite du visiteur (menu de langue), comme l'interface.
    try {
      var saved = localStorage.getItem('albexia_langue');
      if (saved && TEXTES[saved]) return saved;
    } catch (e) {}
    // 2) Page statique : sa langue déclarée.
    var r = document.documentElement;
    if (r.hasAttribute('data-static-lang') && TEXTES[r.lang]) return r.lang;
    // 3) Langue du navigateur, sinon français.
    var nav = (navigator.language || 'fr').slice(0, 2).toLowerCase();
    return TEXTES[nav] ? nav : 'fr';
  }

  function afficherBanniere() {
    styles();
    var T = TEXTES[langueVisiteur()] || TEXTES.fr;
    var fond = document.createElement('div');
    fond.id = 'albexia-consent';
    fond.setAttribute('role', 'dialog');
    fond.setAttribute('aria-label', T.titre);
    fond.innerHTML =
      '<div class="ac-carte">' + BISCUIT +
      '<h2>' + T.titre + '</h2>' +
      '<p>' + T.texte + '</p>' +
      '<div class="ac-btns">' +
      '<button type="button" class="ac-b ac-refuser">' + T.refuser + '</button>' +
      '<button type="button" class="ac-b ac-accepter">' + T.accepter + '</button>' +
      '</div></div>';
    document.body.appendChild(fond);
    function fermer(valeur) {
      enregistrer(valeur); fond.remove();
      if (valeur === 'accepte') chargerGA();
    }
    fond.querySelector('.ac-accepter').onclick = function () { fermer('accepte'); };
    fond.querySelector('.ac-refuser').onclick = function () { fermer('refuse'); };

    // Le site enregistre chaque changement de langue dans albexia_langue :
    // on surveille cette valeur tant que le bandeau est affiché.
    var courante = langueVisiteur();
    var surveillance = setInterval(function () {
      if (!document.getElementById('albexia-consent')) { clearInterval(surveillance); return; }
      var nouvelle = langueVisiteur();
      if (nouvelle !== courante) { courante = nouvelle; majTextes(nouvelle); }
    }, 400);
  }

  // Met à jour les textes du bandeau si le visiteur change de langue pendant qu'il est affiché.
  function majTextes(code) {
    var fond = document.getElementById('albexia-consent');
    if (!fond) return;
    var T = TEXTES[code] || TEXTES.fr;
    fond.setAttribute('aria-label', T.titre);
    fond.querySelector('h2').textContent = T.titre;
    fond.querySelector('p').textContent = T.texte;
    fond.querySelector('.ac-refuser').textContent = T.refuser;
    fond.querySelector('.ac-accepter').textContent = T.accepter;
  }

  var choix = null;
  try { choix = localStorage.getItem(CLE); } catch (e) {}
  if (choix === 'accepte') chargerGA();
  else if (choix !== 'refuse') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', afficherBanniere);
    else afficherBanniere();
  }
})();
`;

const IGNORES = new Set(['.git', 'node_modules', '.github', 'scripts', 'components', 'admin']);
let modifiees = 0, migrees = 0, deja = 0, sansHead = 0;

function parcourir(dir) {
  for (const nom of fs.readdirSync(dir)) {
    if (IGNORES.has(nom)) continue;
    const chemin = path.join(dir, nom);
    if (fs.statSync(chemin).isDirectory()) { parcourir(chemin); continue; }
    if (!nom.endsWith('.html')) continue;
    const html = fs.readFileSync(chemin, 'utf8');
    let out = html;
    const avait = ancienBloc.test(html);
    out = out.replace(ancienBloc, '');
    if (!out.includes('/js/consent.js')) {
      const m = out.match(/<\/head>/i);
      if (!m) { sansHead++; console.warn('Pas de </head> :', chemin); continue; }
      out = out.replace(m[0], '  ' + TAG + '\n' + m[0]);
    }
    if (out === html) { deja++; continue; }
    if (!dryRun) fs.writeFileSync(chemin, out);
    modifiees++;
    if (avait) migrees++;
  }
}

if (!dryRun) fs.writeFileSync(path.join(racine, 'js', 'consent.js'), consentJs);
parcourir(racine);
console.log(`${dryRun ? '[simulation] ' : ''}modifiées: ${modifiees} (dont ${migrees} migrées depuis l'ancien GA) · déjà à jour: ${deja} · sans </head>: ${sansHead}`);
