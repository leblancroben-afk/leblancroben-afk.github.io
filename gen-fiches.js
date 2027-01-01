#!/usr/bin/env node
/* ═══════════════════════════════════════════════════════
   gen-fiches.js — Générateur de fiches outils Albexia
   Source : Firestore collections "outils", "articles", "comparaisons"
   Sortie : tools/{plan}/{langue}/{slug}/
            articles/{langue}/{slug}/
            comparateur/{slug}/
   Usage  : node gen-fiches.js

   ── Génération incrémentale ──
   Chaque doc lu est hashé (SHA-256 de son contenu). L'état
   (hash + updatedAt par doc) est persisté dans .gen-state.json,
   committé dans le repo avec le reste. Un doc dont le hash n'a
   pas changé depuis le dernier run n'est PAS réécrit sur disque
   — ça évite du bruit Git et du travail inutile.

   Important : ceci NE réduit PAS le nombre de lectures Firestore
   (chaque doc doit être lu pour calculer son hash et détecter les
   suppressions), seulement le nombre d'écritures fichier/Git.
   Réduire les lectures elles-mêmes demanderait des requêtes
   partielles (where updatedAt > lastRun) qui manqueraient les
   suppressions et les docs jamais resauvegardés — jugé trop
   fragile pour l'instant.

   Cascade : si un outil référencé par une comparaison a changé
   (note, prix, etc.), la comparaison est régénérée même si son
   propre contenu n'a pas bougé, pour rester synchronisée.
   ═══════════════════════════════════════════════════════ */

const { initializeApp, cert } = require('firebase-admin/app');
const { getFirestore }        = require('firebase-admin/firestore');
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
// ── Adresse canonique unique : toute adresse leblancroben-afk.github.io écrite dans les pages
// générées (images, og:image, données structurées…) devient albexia.com. Les fichiers
// ne sont pas modifiés ailleurs : la normalisation se fait à l'écriture seulement.
const _ecrireFichier = fs.writeFileSync;
fs.writeFileSync = (chemin, contenu, ...reste) => {
  if (typeof contenu === 'string' && /\.(html|xml|txt|json)$/i.test(String(chemin))) {
    contenu = contenu.split('https://leblancroben-afk.github.io/').join('https://albexia.com/')
                     .split('https://leblancroben-afk.github.io"').join('https://albexia.com"');
  }
  return _ecrireFichier(chemin, contenu, ...reste);
};

const ArticleCats = require('./js/categories-articles.js'); // nomenclature unique des catégories d'articles
const { genererPagesCategories, categoryName, canonicalCategory, slugifyFallback } = require('./categorie-template.js');

// ── Init Firebase Admin ──────────────────────────────────
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
initializeApp({ credential: cert(serviceAccount) });
const db = getFirestore();

// ── État de génération incrémentale ──────────────────────
const STATE_PATH = '.gen-state.json';

// Change cette valeur quand le gabarit des pages change (header, footer, nav…)
// pour forcer la régénération de toutes les pages.
const TEMPLATE_VERSION = 'layout-v3'; // v21 : boutons J'aime partagés sur les pages niches

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    if (s.templateVersion !== TEMPLATE_VERSION) throw new Error('gabarit modifié');
    return s;
  } catch {
    // Premier run, fichier absent/corrompu ou gabarit modifié : tout est régénéré.
    return { outils: {}, articles: {}, comparaisons: {}, niches: {} };
  }
}

function saveState(state) {
  fs.writeFileSync(
    STATE_PATH,
    JSON.stringify({ ...state, templateVersion: TEMPLATE_VERSION }, null, 2),
    'utf8'
  );
}

// Hash stable du contenu d'un doc (indépendant de l'ordre des clés).
// On exclut updatedAt du hash : c'est un timestamp serveur qui change
// à chaque save même si le contenu réel est identique (ex: ré-ouverture
// puis fermeture d'un formulaire sans modif) — l'inclure ferait
// régénérer inutilement à chaque simple resauvegarde.
function hashDoc(data) {
  const { updatedAt, ...rest } = data;
  const sorted = JSON.stringify(rest, Object.keys(rest).sort());
  return crypto.createHash('sha256').update(sorted).digest('hex');
}

function updatedAtMs(data) {
  const u = data.updatedAt;
  if (!u) return 0;
  // Firestore Timestamp (admin SDK) expose toMillis()
  if (typeof u.toMillis === 'function') return u.toMillis();
  if (u instanceof Date) return u.getTime();
  return 0;
}

// ── Helpers ──────────────────────────────────────────────
function slugify(str) {
  return (str || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
}

// Un même outil existe comme plusieurs documents Firestore distincts (un par
// langue : fr/en/es). On déduplique par nom plutôt que de compter sur la
// fiabilité du champ "langue" sur chaque variante — plus robuste, peu
// importe la cause exacte d'un éventuel doublon (langue mal renseignée,
// vraie duplication accidentelle, etc.). En cas de plusieurs variantes du
// même nom, on garde en priorité celle en français.
function deduplicateParNom(tools) {
  const parNom = new Map();
  for (const t of tools) {
    const key = slugify(t.name);
    if (!key) continue;
    const existant = parNom.get(key);
    if (!existant) { parNom.set(key, t); continue; }
    const existantEstFr = !existant.langue || existant.langue === 'fr';
    const candidatEstFr = !t.langue || t.langue === 'fr';
    if (!existantEstFr && candidatEstFr) parNom.set(key, t); // remplace par la version FR
  }
  return [...parNom.values()];
}

function badgePrice(price, langue) {
  const labels = {
    fr: { gratuit:'Gratuit', freemium:'Freemium', payant:'Payant' },
    en: { gratuit:'Free',    freemium:'Freemium', payant:'Paid'   },
    es: { gratuit:'Gratis',  freemium:'Freemium', payant:'De pago'},
  };
  const l = labels[langue] || labels.fr;
  const map = {
    gratuit:  `<span class="tool-badge badge-hot">${l.gratuit}</span>`,
    freemium: `<span class="tool-badge badge-freemium">${l.freemium}</span>`,
    payant:   `<span class="tool-badge badge-cat">${l.payant}</span>`,
  };
  return map[price] || '';
}

function stars(note, langue = 'fr') {
  const n = Math.round(note || 0);
  const newLabel = { fr: 'Nouveau', en: 'New', es: 'Nuevo' }[langue] || 'Nouveau';
  return Array.from({length:5}, (_,i) =>
    `<span class="star ${i < n ? 'on' : ''}">★</span>`
  ).join('') + `<span class="star-label">${note ? note+'/5' : newLabel}</span>`;
}

// R = chemin absolu vers la racine du site (site servi à la racine du domaine)
const R = '/';
const SITE_ORIGIN = 'https://albexia.com';

function reecrireAnciensDomaines(html) {
  return html ? html.replace(/https:\/\/ia-directory\.github\.io\/(?:annuaire-ia\/)?/g, SITE_ORIGIN + '/') : html;
}
// Header et footer : voir layout.js (pages statiques traduites + variantes dynamiques i18n.js)
const { navHTML, footerHTML, navDynamicHTML, footerDynamicHTML } = require('./layout');
const { generateFiche, avisOutilPageHTML, normaliserSousCategorie, FAVICON } = require('./fiche-outil');
const { generateFAQPage, faqLangueDisponible, faqTextes, faqRedirectHTML, t: tUI } = require('./faq-template'); // gabarit FAQ unique (même règle que les fiches) // template unique de fiche outil + page « tous les avis »

function sharedJS() {
  return '';
}

function faqJS() {
  return `<script>
  document.querySelectorAll('.faq-q').forEach(q => {
    q.addEventListener('click', () => q.parentElement.classList.toggle('open'));
  });
</script>`;
}

function tutorialJS() {
  return `<script>
  function toggleTutorial(id) {
    const item = document.getElementById(id);
    const isOpen = item.classList.contains('open');
    document.querySelectorAll('.tutorial-item.open').forEach(el => {
      if (el.id !== id) { el.classList.remove('open'); const f = el.querySelector('iframe'); if (f) f.src=''; }
    });
    if (isOpen) { item.classList.remove('open'); const f = item.querySelector('iframe'); if (f) f.src=''; }
    else { item.classList.add('open'); const f = item.querySelector('iframe[data-src]'); if (f && !f.src) f.src=f.dataset.src; }
  }
</script>`;
}



// ════════════════════════════════════════════════════════════
// BALISES SEO MULTILINGUES (canonical, hreflang, og:locale)
// Fonction commune réutilisée par les fiches outils ET les articles,
// pour ne jamais dupliquer ni faire diverger cette logique sensible au SEO.
// ════════════════════════════════════════════════════════════
function seoHeadTags(langue, langueUrls) {
  const canonicalUrl = langueUrls[langue];

  // Le x-default pointe vers le FR si disponible, sinon la langue courante —
  // jamais vers une langue absente (éviterait un hreflang -> 404).
  const xDefaultUrl = langueUrls.fr || canonicalUrl;

  const hreflangTags = Object.entries(langueUrls)
    .map(([langCode, u]) => `  <link rel="alternate" hreflang="${langCode}" href="${u}" />`)
    .join('\n') + `\n  <link rel="alternate" hreflang="x-default" href="${xDefaultUrl}" />`;

  const ogLocales = { fr: 'fr_FR', en: 'en_US', es: 'es_ES' };
  const ogLocale = ogLocales[langue] || 'fr_FR';
  const ogLocaleAlternates = Object.keys(langueUrls)
    .filter(l => l !== langue)
    .map(l => `  <meta property="og:locale:alternate" content="${ogLocales[l] || l}" />`)
    .join('\n');

  return { canonicalUrl, hreflangTags, ogLocale, ogLocaleAlternates };
}

// Construit la map {langue: url} pour un outil, en résolvant ses traductions
// (qui référencent des IDs) vers les URLs réelles des fiches correspondantes.
function toolLangueUrls(tool, allTools) {
  const slug = slugify(tool.name);
  const folder = tool.plan === 'featured' ? 'featured' : tool.plan === 'starter' ? 'starter' : 'standard';
  const langue = tool.langue || 'fr';
  const canonicalUrl = `${SITE_ORIGIN}/tools/${folder}/${langue}/${slug}/`;
  const langueUrls = { [langue]: canonicalUrl };

  for (const [langCode, relId] of Object.entries(tool.traductions || {})) {
    const rel = allTools.find(t => String(t.id) === String(relId));
    if (rel) {
      const relSlug = slugify(rel.name);
      const relFolder = rel.plan === 'featured' ? 'featured' : rel.plan === 'starter' ? 'starter' : 'standard';
      const relLangue = rel.langue || langCode;
      if (relSlug) langueUrls[relLangue] = `${SITE_ORIGIN}/tools/${relFolder}/${relLangue}/${relSlug}/`;
    }
  }
  return langueUrls;
}

// ════════════════════════════════════════════════════════════
// GÉNÉRATEUR STANDARD
// ════════════════════════════════════════════════════════════
// ════════════════════════════════════════════════════════════
// GÉNÉRATEUR — TAKEOVER OUTIL HORS LIGNE
// (status='offline' écrit par check-liens.js, 7+ échecs consécutifs)
// Reprend le langage visuel de 404.html (voir css/tool-detail.css,
// bloc "OFFLINE TAKEOVER"). La fiche continue d'être servie à son
// URL habituelle — le SEO résiduel (recherches sur le nom de l'outil)
// n'est pas perdu — mais tout le contenu commercial (hero, tarifs,
// fonctionnalités) est remplacé par cette page neutre + alternatives.
// ════════════════════════════════════════════════════════════
function toolFicheUrl(t) {
  const folder = t.plan === 'featured' ? 'featured' : t.plan === 'starter' ? 'starter' : 'standard';
  return `${R}tools/${folder}/${t.langue || 'fr'}/${slugify(t.name)}/`;
}

function generateOfflineTakeover(tool, allTools = []) {
  const { name, description = '', category = '', langue = 'fr' } = tool;
  const titres = {
    fr: `${name} — Outil hors ligne | Albexia`,
    en: `${name} — Tool offline | Albexia`,
    es: `${name} — Herramienta fuera de línea | Albexia`,
  };
  const metaDesc = {
    fr: `${name} ne semble plus être en ligne. Découvrez des alternatives actives dans la même catégorie sur Albexia.`,
    en: `${name} no longer appears to be online. Discover active alternatives in the same category on Albexia.`,
    es: `${name} ya no parece estar en línea. Descubre alternativas activas en la misma categoría en Albexia.`,
  }[langue] || `${name} ne semble plus être en ligne.`;
  const { canonicalUrl, hreflangTags, ogLocale, ogLocaleAlternates } = seoHeadTags(langue, toolLangueUrls(tool, allTools));

  const dateVerif = tool.updatedAt && typeof tool.updatedAt.toDate === 'function'
    ? tool.updatedAt.toDate().toLocaleDateString(langue === 'en' ? 'en-GB' : langue === 'es' ? 'es-ES' : 'fr-FR', { day: 'numeric', month: 'long', year: 'numeric' })
    : '';

  // Alternatives calculées au build : même catégorie, actives uniquement,
  // jamais un autre outil mort. Triées par note.
  const alternatives = allTools
    .filter(t => t.langue === langue && t.category === category && t.name !== name && t.status !== 'offline' && t.status !== 'warning')
    .sort((a, b) => (b.note || b.rating || 0) - (a.note || a.rating || 0))
    .slice(0, 3);

  const labels = {
    fr: { headline: 'est', word: 'hors ligne', body: `Nous vérifions ce lien régulièrement, et il ne répond plus depuis un moment. L'outil a peut-être fermé, changé de nom, ou déménagé sans laisser d'adresse.`,
          verif: dateVerif ? `Dernière vérification le ${dateVerif}.` : '', altLabel: 'Alternative', linksLabel: 'Dans la même catégorie', foot: 'OUTIL HORS LIGNE',
          about: `${name} était référencé dans la catégorie ${category || 'outils IA'} sur Albexia.` },
    en: { headline: 'is', word: 'offline', body: `We check this link regularly, and it hasn't responded in a while. The tool may have shut down, rebranded, or moved without a trace.`,
          verif: dateVerif ? `Last checked on ${dateVerif}.` : '', altLabel: 'Alternative', linksLabel: 'In the same category', foot: 'TOOL OFFLINE',
          about: `${name} was listed in the ${categoryName(category, 'en') || 'AI tools'} category on Albexia.` },
    es: { headline: 'está', word: 'fuera de línea', body: `Verificamos este enlace regularmente, y no responde desde hace un tiempo. La herramienta puede haber cerrado, cambiado de nombre o mudado sin dejar rastro.`,
          verif: dateVerif ? `Última verificación el ${dateVerif}.` : '', altLabel: 'Alternativa', linksLabel: 'En la misma categoría', foot: 'HERRAMIENTA FUERA DE LÍNEA',
          about: `${name} estaba listada en la categoría ${categoryName(category, 'es') || 'herramientas IA'} en Albexia.` },
  };
  const t = labels[langue] || labels.fr;

  const altLinksHTML = alternatives.map(alt => `
    <a href="${toolFicheUrl(alt)}" class="offline-link-item">
      <div>
        <span class="offline-link-label">${t.altLabel}</span>
        <span class="offline-link-main">${alt.emoji || '🤖'} ${alt.name}</span>
        <span class="offline-link-sub">${(alt.description || '').slice(0, 90)}</span>
      </div>
      <span class="offline-link-arrow">→</span>
    </a>`).join('');

  return `<!DOCTYPE html>
<html lang="${langue}">
<head>
  <meta charset="UTF-8">
  <script src="${R}js/theme.js"></script><meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${titres[langue] || titres.fr}</title>
  <meta name="description" content="${metaDesc}">
  <meta name="robots" content="index, follow">
  <link rel="canonical" href="${canonicalUrl}">
${hreflangTags}
  <meta property="og:title" content="${titres[langue] || titres.fr}">
  <meta property="og:description" content="${metaDesc}">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${canonicalUrl}">
  <meta property="og:locale" content="${ogLocale}">
${ogLocaleAlternates}
  <link rel="icon" type="image/png" sizes="512x512" href="https://albexia.com/assets/logo-512.png"><link rel="apple-touch-icon" href="https://albexia.com/assets/logo-512.png">
  <link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500;9..144,600;9..144,700&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="${R}css/style.css">
  <link rel="stylesheet" href="${R}css/tool-detail.css">
  <link rel="stylesheet" href="${R}css/themes.css">
</head>
<body>
${navHTML(langue)}
<main><div class="container">
  <div class="tool-breadcrumb"><div class="container">
    <a href="${R}#tools">${{fr:'Outils',en:'Tools',es:'Herramientas'}[langue]||'Outils'}</a> ›
    <a href="${R}#tools">${categoryName(category, langue)}</a> › <span>${name}</span>
  </div></div>

  <div class="offline-page"><div class="offline-container">
    <div class="offline-giant">${name}</div>
    <h1 class="offline-headline">${name} ${t.headline} <span class="word-h">${t.word}</span>.</h1>
    <p class="offline-body-text">${t.body}${t.verif ? ` <span class="em">${t.verif}</span>` : ''}</p>

    <div class="offline-about">
      <strong>${name}</strong> — ${t.about} ${description ? description : ''}
    </div>

    ${altLinksHTML ? `
    <div class="offline-divider"></div>
    <div class="offline-links-label">${t.linksLabel}</div>
    <div class="offline-links">${altLinksHTML}</div>` : ''}

    <p class="offline-foot">${t.foot} · <span>${name.toUpperCase()}</span></p>
  </div></div>
</div></main>
${footerHTML(langue)}
${sharedJS()}
</body>
</html>`;
}




// ════════════════════════════════════════════════════════════
// GÉNÉRATEUR ARTICLES (blog)
// Source : Firestore collection "articles"
// Sortie : articles/{langue}/{slug}/
// ════════════════════════════════════════════════════════════
function articleNavHTML(langue) {
  // Nav identique à navHTML() mais depuis un fichier à 3 niveaux de profondeur
  // (articles/{langue}/{slug}/) — on réutilise navHTML() telle quelle
  // car R est un chemin absolu ('/'), donc la profondeur du fichier n'a aucune
  // incidence sur les liens : c'est tout l'intérêt des chemins absolus.
  return navHTML(langue);
}

// ═══════════════════════════════════════════════════════
//  ARTICLES CRÉATEURS — rendu sécurisé depuis contenu[] structuré
//  (jamais de HTML fourni par le créateur, voir schéma articles_createurs)
// ═══════════════════════════════════════════════════════

function escHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Transforme les marqueurs texte brut (façon Medium/Markdown) en balises
// sûres — appliqué UNIQUEMENT sur du texte déjà passé par escHtml().
// Syntaxes supportées : **gras**, *italique*, ~~barré~~, `code`,
// ==surligné==, {c:couleur}...{/c} (palette fixe ci-dessous, jamais une
// couleur arbitraire), [texte](url) (validée http/https, sinon rendue en
// texte brut). Aucun des caractères utilisés par ces marqueurs n'est
// neutralisé par escHtml(), donc cette fonction ne peut produire que les
// balises explicitement listées ici — aucune injection possible même à
// partir d'un marqueur malformé ou imbriqué.
//
// IMPORTANT : cette fonction doit rester STRICTEMENT identique à sa
// jumelle dans profil.html (même ordre, mêmes regex) — c'est ce qui
// garantit que l'aperçu du créateur correspond exactement au rendu publié.
const PALETTE_COULEURS_ARTICLE = { rouge: '#ff6b6b', bleu: '#4dabf7', vert: '#51cf66', jaune: '#ffd43b', violet: '#a78bfa' };
function appliquerMarkdownLite(texteEchappe) {
  return texteEchappe
    .replace(/\[([^\[\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" rel="nofollow noopener" target="_blank">$1</a>')
    .replace(/\{c:(rouge|bleu|vert|jaune|violet)\}(.+?)\{\/c\}/g, (m, id, texte) => `<span style="color:${PALETTE_COULEURS_ARTICLE[id]}">${texte}</span>`)
    .replace(/==(.+?)==/g, '<mark>$1</mark>')
    .replace(/~~(.+?)~~/g, '<s>$1</s>')
    .replace(/`(.+?)`/g, '<code>$1</code>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>');
}

function renderContenuBloc(bloc) {
  if (!bloc || typeof bloc !== 'object') return '';
  switch (bloc.type) {
    case 'paragraph':
      return `<p>${appliquerMarkdownLite(escHtml(bloc.text))}</p>`;
    case 'heading': {
      const lvl = bloc.level === 3 ? 3 : 2;
      return `<h${lvl}>${escHtml(bloc.text)}</h${lvl}>`;
    }
    case 'list':
      // Compatible avec les anciens articles (items = string[]) et le
      // format enrichi éventuel — items reste toujours un tableau de
      // chaînes brutes ici, le markdown-lite s'applique après échappement.
      return `<ul>${(Array.isArray(bloc.items) ? bloc.items : []).map(i => `<li>${appliquerMarkdownLite(escHtml(i))}</li>`).join('')}</ul>`;
    case 'quote':
      return `<blockquote>${appliquerMarkdownLite(escHtml(bloc.text))}</blockquote>`;
    case 'callout':
      return `<div class="pv-callout">💡 ${appliquerMarkdownLite(escHtml(bloc.text))}</div>`;
    case 'divider':
      return `<hr>`;
    case 'link': {
      // URL validée minimalement : doit démarrer par http(s) — sinon le lien
      // est rendu en texte brut plutôt que cliquable (évite javascript:, data:, etc.)
      const url = String(bloc.url || '');
      const isHttp = /^https?:\/\//i.test(url);
      if (!isHttp) return `<span>${escHtml(bloc.text)}</span>`;
      return `<a href="${escHtml(url)}" rel="nofollow noopener" target="_blank">${escHtml(bloc.text)}</a>`;
    }
    case 'cta': {
      const url = String(bloc.url || '');
      const isHttp = /^https?:\/\//i.test(url);
      if (!isHttp) return '';
      return `<a class="pv-cta" href="${escHtml(url)}" rel="nofollow noopener" target="_blank">${escHtml(bloc.text)}</a>`;
    }
    case 'image': {
      const url = String(bloc.url || '');
      const isHttp = /^https?:\/\//i.test(url);
      if (!isHttp) return '';
      const img = `<img src="${escHtml(url)}" alt="${escHtml(bloc.alt || '')}" loading="lazy" />`;
      return bloc.caption
        ? `<figure>${img}<figcaption>${escHtml(bloc.caption)}</figcaption></figure>`
        : img;
    }
    default:
      // Type inconnu (bug, contournement, champ corrompu) → jamais rendu.
      // C'est la vraie garantie de sécurité : même si une donnée invalide
      // franchit les Firestore security rules, elle ne produit aucune sortie HTML.
      return '';
  }
}

function renderContenuComplet(contenu) {
  if (!Array.isArray(contenu)) return '';
  return contenu.map(renderContenuBloc).join('\n');
}

// Extrait un texte brut (pour meta description / excerpt) à partir du
// premier bloc paragraph — jamais de HTML dans les balises <meta>.
function extraireExcerpt(contenu, maxLen = 155) {
  const premierParagraphe = (contenu || []).find(b => b.type === 'paragraph');
  const texte = premierParagraphe ? String(premierParagraphe.text || '') : '';
  return texte.length > maxLen ? texte.slice(0, maxLen - 1) + '…' : texte;
}

// Récupère l'image og:image d'un site officiel, pour servir de bannière
// automatique quand le créateur n'a pas fourni d'URL manuelle. Échoue
// silencieusement (retourne '') dans tous les cas problématiques — un site
// injoignable, lent, sans balise og:image, ou bloquant les robots ne doit
// jamais faire planter la génération : juste un repli sur l'emoji ✍️.
async function recupererOgImage(urlOutil) {
  if (!urlOutil || !/^https?:\/\//i.test(urlOutil)) return '';
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(urlOutil, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AlbexiaBot/1.0)' }
    });
    clearTimeout(timeout);
    if (!res.ok) return '';
    const html = await res.text();
    const match = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
               || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    const imageUrl = match ? match[1] : '';
    return /^https?:\/\//i.test(imageUrl) ? imageUrl : '';
  } catch {
    return ''; // timeout, réseau, parsing — peu importe la cause, on continue sans bannière
  }
}

// Slug canonique d'un article créateur — titre + suffixe d'id pour garantir
// l'unicité même entre deux titres identiques, sans jamais entrer en
// collision avec un article admin classique. Centralisé ici pour que
// generateArticleCreateur() et main() (génération + nettoyage des
// orphelins) ne puissent jamais diverger sur le calcul du slug d'un
// même article.
function articleCreateurSlug(article) {
  const slugBase = slugify(article.titre);
  return `${slugBase}-${String(article.id).slice(0, 6)}`;
}

// Navigation allégée pour la fiche article créateur UNIQUEMENT — le
// breadcrumb (Accueil › Articles › Titre), déjà présent juste en dessous,
// assure la navigation contextuelle. On retire ici nav-links et
// kebab-wrap (doublons fonctionnels avec le breadcrumb sur CETTE page
// précise) pour éviter deux systèmes de navigation qui font la même
// chose, en gardant le logo. navHTML() elle-même n'est PAS modifiée —
// elle reste utilisée telle quelle par tous les autres templates du site
// (fiches outils, comparateur, niches, glossaire…), qui n'ont pas ce
// doublon avec un breadcrumb. sharedJS() reste appelée normalement sur
// cette page : son code kebab-menu vérifie déjà la présence des éléments
// avant de s'attacher, donc leur absence ici ne casse rien.
async function generateArticleCreateur(article, outilsMap, allArticlesCreateurs = []) {
  const {
    id, titre, categorie = '', extrait = '', outil_slug, contenu, created_at,
    auteur_nom = '', auteur_bio = '', sources = [], mots_cles = [], cta_text = ''
  } = article;
  // outil_slug est choisi par le créateur parmi ses outils revendiqués
  // (voir profil.html), et confirmé/corrigé par l'admin à la
  // pré-validation (voir admin/) — jamais figé unilatéralement
  // par l'un des deux. cta_text suit la même logique : proposé par le
  // créateur, éditable par l'admin avant publication.
  if (!titre) return null;

  const slug = articleCreateurSlug(article);
  const langue = 'fr'; // les articles créateurs sont FR uniquement pour l'instant
  const canonicalUrl = `${SITE_ORIGIN}/articles/${langue}/${slug}/`;

  const dateAffichage = created_at?.toDate
    ? created_at.toDate().toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' })
    : '';
  const dateISO = created_at?.toDate ? created_at.toDate().toISOString() : '';

  const metaDesc = (extrait || extraireExcerpt(contenu)).slice(0, 155);
  const bodyHTML = renderContenuComplet(contenu);
  const titleTag = `${escHtml(titre)} | Albexia`;
  const nbMots = article.nb_mots || (contenu || []).reduce((acc, b) => acc + String(b.text || '').split(/\s+/).filter(Boolean).length, 0);
  const tempsLecture = Math.max(1, Math.round(nbMots / 200));

  const outil = outilsMap?.get(outil_slug);

  // Bannière : priorité à l'URL fournie manuellement par le créateur ;
  // sinon tentative de récupération automatique depuis le site officiel
  // de l'outil (og:image) — échoue silencieusement si indisponible.
  let banniere_url = article.banniere_url && /^https?:\/\//i.test(article.banniere_url)
    ? article.banniere_url
    : '';
  if (!banniere_url && outil?.url_outil) {
    banniere_url = await recupererOgImage(outil.url_outil);
  }
  const bannerTag = banniere_url && /^https?:\/\//i.test(banniere_url)
    ? `<meta property="og:image" content="${escHtml(banniere_url)}" />`
    : '';

  // ── Articles similaires : même catégorie, publiés, jamais l'article
  // lui-même. Pas de système de mots-clés IA côté build pour l'instant —
  // la catégorie est le seul signal fiable disponible. Si aucun autre
  // article ne la partage, la section est simplement omise (jamais de
  // remplissage arbitraire). allArticlesCreateurs est déjà filtré sur
  // statut=='publie' par main() ; le filtre ici est un filet de sécurité,
  // pas une redondance nécessaire.
  const similaires = (allArticlesCreateurs || [])
    .filter(a => a.statut === 'publie' && String(a.id) !== String(id)
      && a.categorie && categorie && a.categorie.toLowerCase() === categorie.toLowerCase())
    .slice(0, 3);

  // ── Plus de cet auteur : même auteur_nom (comparaison insensible à la
  // casse/espaces), publiés, jamais l'article lui-même.
  const normaliseAuteur = s => String(s || '').trim().toLowerCase();
  const memeAuteur = (allArticlesCreateurs || [])
    .filter(a => a.statut === 'publie' && String(a.id) !== String(id)
      && auteur_nom && normaliseAuteur(a.auteur_nom) === normaliseAuteur(auteur_nom))
    .slice(0, 3);

  const articleCardHTML = (a) => {
    const aSlug = articleCreateurSlug(a);
    return `<a href="${R}articles/${a.langue || 'fr'}/${aSlug}/" class="pvac-related-card">
      ${a.banniere_url ? `<img src="${escHtml(a.banniere_url)}" alt="" loading="lazy">` : '<div class="pvac-related-noimg">✍️</div>'}
      <div class="pvac-related-body">
        <span class="pvac-related-cat">${escHtml(a.categorie || '')}</span>
        <p class="pvac-related-titre">${escHtml(a.titre)}</p>
      </div>
    </a>`;
  };

  const similairesHTML = similaires.length ? `
    <div class="sidebar-card">
      <div class="sc-title">À lire également</div>
      ${similaires.map(articleCardHTML).join('')}
    </div>` : '';

  const memeAuteurHTML = memeAuteur.length ? `
    <div class="sidebar-card">
      <div class="sc-title">Plus de ${escHtml(auteur_nom)}</div>
      ${memeAuteur.map(articleCardHTML).join('')}
    </div>` : '';

  const outilLienHTML = outil
    ? `<div class="pvac-cta-card">
        <div class="pvac-cta-label">Outil présenté</div>
        <div class="pvac-cta-titre">Découvrez ${escHtml(outil.nom)}</div>
        ${outil.description ? `<p class="pvac-cta-desc">${escHtml(outil.description).slice(0, 140)}</p>` : ''}
        <a href="${R}tools/${outil.dossierPlan}/${langue}/${outil_slug}/" class="pvac-cta-btn">${escHtml(cta_text) || `Voir la fiche ${escHtml(outil.nom)} →`}</a>
      </div>`
    : '';

  const sourcesHtml = sources.length ? `
    <div class="pvac-sources">
      <h2>Sources et références</h2>
      ${sources.map(s => {
        const url = (s.url || '').trim();
        const href = url ? (/^https?:\/\//i.test(url) ? url : 'https://' + url) : '';
        return `<div class="pvac-source">${s.texte ? `<strong>${escHtml(s.texte)}</strong>` : ''}${s.texte && href ? ' — ' : ''}${href ? `<a href="${escHtml(href)}" target="_blank" rel="nofollow noopener">${escHtml(url)}</a>` : ''}</div>`;
      }).join('')}
    </div>` : '';

  const motsClesHTML = (mots_cles || []).length ? `
    <div class="pvac-tags">
      ${mots_cles.map(m => `<span class="pvac-tag-pill">#${escHtml(m)}</span>`).join('')}
    </div>` : '';

  const jsonLdData = {
    '@context': 'https://schema.org', '@type': 'Article',
    headline: titre, description: metaDesc, inLanguage: langue,
    author: { '@type': 'Person', name: auteur_nom || 'Créateur Albexia' },
    publisher: { '@type': 'Organization', name: 'Albexia', url: SITE_ORIGIN },
    mainEntityOfPage: { '@type': 'WebPage', '@id': canonicalUrl },
  };
  if (dateISO) { jsonLdData.datePublished = dateISO; jsonLdData.dateModified = dateISO; }

  return `<!DOCTYPE html>
<html lang="${langue}">
<head>
  <meta charset="UTF-8" />
  <script src="${R}js/theme.js"></script>
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${titleTag}</title>
  <meta name="description" content="${escHtml(metaDesc)}" />
  <meta name="robots" content="index, follow" />
  <link rel="canonical" href="${canonicalUrl}" />
  <meta property="og:title" content="${escHtml(titre)} | Albexia" />
  <meta property="og:description" content="${escHtml(metaDesc)}" />
  <meta property="og:type" content="article" />
  <meta property="og:url" content="${canonicalUrl}" />
${bannerTag}
  <script type="application/ld+json">${JSON.stringify(jsonLdData)}</script>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@300;400;500;600&family=Syne:wght@700;800&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="${R}css/style.css" />
  <link rel="stylesheet" href="${R}css/article.css" />
  <style>
    /* ── Blocs de contenu créateurs (paragraph/quote/callout/cta/etc.) ── */
    .article-body p:first-of-type { font-size: 1.1em; }
    .article-body blockquote { border-left: 3px solid #6c63ff; padding: 8px 20px; margin: 20px 0; font-style: italic; color: #c8c8d0; }
    .pv-callout { background: rgba(255,157,108,.08); border: 1px solid rgba(255,157,108,.25); border-left: 3px solid #ff9d6c; border-radius: 8px; padding: 16px 18px; margin: 20px 0; }
    .pv-cta { display: block; text-align: center; background: #00d4aa; color: #0a0a12; font-weight: 700; text-decoration: none; padding: 16px 24px; border-radius: 10px; margin: 24px 0; text-transform: uppercase; font-size: .85rem; letter-spacing: .03em; }
    .article-body hr { border: none; border-top: 1px solid rgba(255,255,255,.1); margin: 32px 0; }
    .article-body figure { margin: 20px 0; }
    .article-body figcaption { font-size: .8rem; color: #8a8a9a; text-align: center; margin-top: 8px; }

    /* ── Layout créateur : fil d'Ariane + grille contenu/sidebar ── */
    .pvac-breadcrumb { font-size: 11px; color: #7a7a9a; padding: 16px 32px 0; max-width: 1280px; margin: 0 auto; }
    .pvac-breadcrumb a { color: #7a7a9a; text-decoration: none; }
    .pvac-breadcrumb a:hover { color: #a8a3ff; }
    .pvac-breadcrumb span.sep { margin: 0 6px; color: #4a4a6a; }
    .pvac-grid { display: grid; grid-template-columns: minmax(0,1fr) 320px; gap: 40px; max-width: 1280px; margin: 0 auto; padding: 20px 32px 64px; align-items: start; }
    @media (max-width: 900px) { .pvac-grid { grid-template-columns: 1fr; padding: 16px 20px 48px; gap: 24px; } }

    .pvac-cover { border-radius: 14px; overflow: hidden; margin: 20px 0 28px; border: 1px solid rgba(255,255,255,0.07); }
    .pvac-cover img { width: 100%; max-height: 420px; object-fit: cover; display: block; }

    .pvac-meta-row { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; margin: 14px 0 4px; font-size: 12px; color: #7a7a9a; }
    .pvac-author-chip { display: flex; align-items: center; gap: 8px; color: #f0f0f5; font-size: 13px; }
    .pvac-author-avatar {
      width: 30px; height: 30px; border-radius: 50%; background: linear-gradient(135deg,#6c63ff,#ff6b9d);
      display: flex; align-items: center; justify-content: center; color: #fff; font-weight: 700; font-size: 12px; flex-shrink: 0;
    }
    .pvac-actions { margin-left: auto; display: flex; gap: 8px; align-items: center; }
    .pvac-icon-btn {
      display: inline-flex; align-items: center; gap: 6px; background: #12121a; border: 1px solid rgba(255,255,255,0.07);
      color: #7a7a9a; border-radius: 20px; padding: 7px 14px; font-size: 12px; font-weight: 600; cursor: pointer; font-family: 'DM Sans', sans-serif;
      transition: border-color .15s, color .15s;
    }
    .pvac-icon-btn:hover { border-color: rgba(255,255,255,0.4); color: #fff; }
    .pvac-icon-btn.liked { color: #fff; border-color: rgba(255,255,255,0.4); }
    .pvac-share-wrap { position: relative; }
    .pvac-share-panel {
      display: none; position: absolute; right: 0; top: 38px; background: #12121a; border: 1px solid rgba(255,255,255,0.07);
      border-radius: 10px; padding: 6px; min-width: 150px; z-index: 10; box-shadow: 0 10px 30px rgba(0,0,0,0.4);
    }
    .pvac-share-panel.show { display: block; }
    .pvac-share-panel button {
      display: block; width: 100%; text-align: left; background: none; border: none; color: #f0f0f5; font-size: 12px;
      padding: 9px 10px; border-radius: 6px; cursor: pointer; font-family: 'DM Sans', sans-serif;
    }
    .pvac-share-panel button:hover { background: #1a1a26; }

    .pvac-tags { display: flex; flex-wrap: wrap; gap: 8px; margin: 28px 0 0; padding-top: 20px; border-top: 1px solid rgba(255,255,255,0.07); }
    .pvac-tag-pill { background: rgba(108,99,255,0.12); color: #a8a3ff; padding: 5px 12px; border-radius: 20px; font-size: 12px; font-weight: 600; }

    .pvac-sources { border-top: 1px solid rgba(255,255,255,0.07); margin-top: 28px; padding-top: 20px; }
    .pvac-sources h2 { font-family: 'Syne', sans-serif; font-size: 1.05rem; margin: 0 0 12px; }
    .pvac-source { font-size: 13px; line-height: 1.7; margin: 6px 0; color: #c8c8d0; }
    .pvac-source a { color: #a8a3ff; word-break: break-all; }

    .pvac-cta-card {
      background: linear-gradient(135deg, rgba(108,99,255,0.1), rgba(0,212,170,0.06)); border: 1px solid rgba(108,99,255,0.25);
      border-radius: 14px; padding: 24px; margin: 32px 0; display: flex; flex-direction: column; gap: 10px;
    }
    .pvac-cta-label { font-size: 10px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: #a8a3ff; }
    .pvac-cta-titre { font-family: 'Syne', sans-serif; font-size: 19px; font-weight: 700; }
    .pvac-cta-desc { font-size: 13px; color: #c8c8d0; line-height: 1.6; }
    .pvac-cta-btn {
      align-self: flex-start; background: #fff; color: #0a0a12; font-weight: 700; text-decoration: none;
      padding: 11px 20px; border-radius: 8px; font-size: 13px; margin-top: 4px;
    }

    /* ── Sidebar (sticky, pattern Albexia — voir albexia-design skill) ── */
    .pvac-sidebar { display: flex; flex-direction: column; gap: 16px; }
    .pvac-sidebar .sidebar-card {
      background: #12121a; border: 1px solid rgba(255,255,255,0.07); border-radius: 14px; padding: 20px;
    }
    .pvac-sidebar .sidebar-card:nth-child(1) { position: sticky; top: 80px; }
    .pvac-sidebar .sidebar-card:nth-child(2) { position: sticky; top: 96px; }
    .pvac-sidebar .sidebar-card:nth-child(3) { position: sticky; top: 112px; }
    @media (max-width: 900px) { .pvac-sidebar .sidebar-card { position: static !important; } }
    .sc-title { font-family: 'Syne', sans-serif; font-weight: 700; font-size: 14px; margin-bottom: 14px; }

    .pvac-toc { border-left: 2px solid rgba(255,255,255,0.07); padding-left: 12px; display: flex; flex-direction: column; }
    .pvac-toc a { display: block; padding: 6px 0; font-size: 12px; color: #7a7a9a; text-decoration: none; line-height: 1.4; }
    .pvac-toc a:hover { color: #f0f0f5; }
    .pvac-toc a.active { color: #a8a3ff; font-weight: 700; }
    .pvac-toc a.pvac-toc-h3 { padding-left: 14px; font-size: 11px; }

    .pvac-author-card { display: flex; gap: 10px; align-items: flex-start; margin-bottom: 10px; }
    .pvac-author-name { font-family: 'Syne', sans-serif; font-weight: 700; font-size: 13px; }
    .pvac-author-bio { font-size: 12px; line-height: 1.6; color: #7a7a9a; margin-top: 8px; }

    .pvac-related-card { display: flex; gap: 10px; text-decoration: none; margin-bottom: 12px; align-items: flex-start; }
    .pvac-related-card:last-child { margin-bottom: 0; }
    .pvac-related-card img, .pvac-related-noimg {
      width: 56px; height: 56px; border-radius: 8px; object-fit: cover; flex-shrink: 0;
      background: linear-gradient(135deg,#1a1a26,#12121a); display: flex; align-items: center; justify-content: center; font-size: 18px;
    }
    .pvac-related-cat { font-size: 10px; color: var(--text-muted); font-weight: 600; text-transform: uppercase; letter-spacing: .04em; }
    .pvac-related-titre { font-size: 12px; line-height: 1.4; color: #fff; margin: 3px 0 0; }
    .pvac-related-card, .pvac-related-card:visited, .pvac-related-card:hover { color: #fff; }
    .pvac-related-card:hover .pvac-related-titre, .pvac-related-card:visited .pvac-related-titre { color: #fff; }
  </style>
  <link rel="stylesheet" href="${R}css/themes.css">
</head>
<body>

${navHTML('fr')}

<div class="pvac-breadcrumb">
  <a href="${R}">Accueil</a><span class="sep">›</span>
  <a href="${R}#blog">Articles</a><span class="sep">›</span>
  <span>${escHtml(titre)}</span>
</div>

<main class="article-main">
<div class="pvac-grid">

  <article class="pvac-article">
    <header class="article-header">
      <div class="article-meta-top">
        <span class="article-cat fond">${escHtml(ArticleCats.libelle(categorie || 'Outils IA', 'fr'))}</span>
        <span class="dot"></span>
        <span class="article-date">${dateAffichage}</span>
        <span class="dot"></span>
        <span class="article-readtime">${tempsLecture} min</span>
      </div>
      <h1 class="article-title">${escHtml(titre)}</h1>
      ${extrait ? `<p style="font-size:15px;line-height:1.7;color:#c8c8d0;margin:10px 0 0;">${escHtml(extrait)}</p>` : ''}

      <div class="pvac-meta-row">
        <div class="pvac-author-chip">
          <span class="pvac-author-avatar">${escHtml((auteur_nom || 'A').charAt(0).toUpperCase())}</span>
          <strong>${escHtml(auteur_nom || 'Créateur Albexia')}</strong>
        </div>
        <span id="pvac-vues">·</span>
        <div class="pvac-actions">
          <button class="pvac-icon-btn" id="pvac-like-btn" onclick="window._pvacToggleLike()">♡ <span id="pvac-like-count">0</span></button>
          <div class="pvac-share-wrap">
            <button class="pvac-icon-btn" id="pvac-share-btn">↗ Partager</button>
            <div class="pvac-share-panel" id="pvac-share-panel">
              <button onclick="navigator.clipboard.writeText(window.location.href);document.getElementById('pvac-share-panel').classList.remove('show')">Copier le lien</button>
              <button onclick="if(navigator.share){navigator.share({title:document.title,url:window.location.href})}">Partager…</button>
            </div>
          </div>
        </div>
      </div>
    </header>

    ${banniere_url ? `<div class="pvac-cover"><img src="${escHtml(banniere_url)}" alt="${escHtml(titre)}" loading="lazy"></div>` : ''}

    <div class="article-body" id="pvac-content">
${bodyHTML}
    </div>

    ${outilLienHTML}
    ${motsClesHTML}
    ${sourcesHtml}
  </article>

  <aside class="pvac-sidebar">
    <div class="sidebar-card">
      <div class="sc-title">Sommaire</div>
      <div class="pvac-toc" id="pvac-toc"></div>
    </div>

    <div class="sidebar-card">
      <div class="sc-title">L'auteur</div>
      <div class="pvac-author-card">
        <span class="pvac-author-avatar" style="width:38px;height:38px;font-size:15px;">${escHtml((auteur_nom || 'A').charAt(0).toUpperCase())}</span>
        <div class="pvac-author-name">${escHtml(auteur_nom || 'Créateur Albexia')}</div>
      </div>
      ${auteur_bio ? `<p class="pvac-author-bio">${escHtml(auteur_bio)}</p>` : ''}
    </div>

    ${similairesHTML}
    ${memeAuteurHTML}
  </aside>

</div>
</main>

${footerHTML(langue)}
${sharedJS()}

<script>
  // ── Sommaire automatique + surlignage actif au scroll ──
  (function() {
    const content = document.getElementById('pvac-content');
    const toc = document.getElementById('pvac-toc');
    if (!content || !toc) return;
    const headings = content.querySelectorAll('h2, h3');
    if (!headings.length) { document.querySelectorAll('.pvac-sidebar .sidebar-card')[0]?.remove(); return; }
    headings.forEach((h, i) => {
      if (!h.id) {
        h.id = h.textContent.trim().toLowerCase()
          .normalize('NFD').replace(/[\\u0300-\\u036f]/g, '')
          .replace(/[^\\w\\s-]/g, '').replace(/\\s+/g, '-').replace(/-+/g, '-') || ('section-' + i);
      }
      const a = document.createElement('a');
      a.href = '#' + h.id;
      a.textContent = h.textContent;
      if (h.tagName === 'H3') a.classList.add('pvac-toc-h3');
      toc.appendChild(a);
    });
    const links = toc.querySelectorAll('a');
    const observer = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          links.forEach(l => l.classList.remove('active'));
          toc.querySelector('a[href="#' + entry.target.id + '"]')?.classList.add('active');
        }
      });
    }, { rootMargin: '-80px 0px -70% 0px' });
    headings.forEach(h => observer.observe(h));
  })();

  // ── Partage ──
  (function() {
    const btn = document.getElementById('pvac-share-btn');
    const panel = document.getElementById('pvac-share-panel');
    if (!btn || !panel) return;
    btn.addEventListener('click', (e) => { e.stopPropagation(); panel.classList.toggle('show'); });
    document.addEventListener('click', (e) => { if (!panel.contains(e.target) && e.target !== btn) panel.classList.remove('show'); });
  })();
</script>

<script type="module">
  import { getArticleCreateurStats, incrementArticleViews, toggleLikeArticle } from '${R}js/firestore.js';
  import { auth, onAuthStateChanged } from '${R}js/firebase-config.js';

  const ARTICLE_ID = ${JSON.stringify(String(id))};
  let _currentUser = null;
  let _likedByMe = false;

  function _renderCounts(vues, likesCount, liked) {
    const vuesEl = document.getElementById('pvac-vues');
    if (vuesEl) vuesEl.textContent = vues + (vues === 1 ? ' vue' : ' vues');
    const likeBtn = document.getElementById('pvac-like-btn');
    if (likeBtn) {
      likeBtn.classList.toggle('liked', !!liked);
      likeBtn.innerHTML = (liked ? '♥' : '♡') + ' <span id="pvac-like-count">' + likesCount + '</span>';
    }
  }

  onAuthStateChanged(auth, async (user) => {
    _currentUser = user;
    try {
      const stats = await getArticleCreateurStats(ARTICLE_ID, user ? user.uid : null);
      _likedByMe = stats.likedByCurrentUser;
      _renderCounts(stats.vues, stats.likesCount, _likedByMe);
    } catch (e) { /* silencieux */ }
  });

  // Incrémenté une fois par chargement de page, indépendamment de l'état
  // d'authentification (voir règles Firestore : écriture publique limitée
  // au seul champ "vues", +1 exact).
  incrementArticleViews(ARTICLE_ID).catch(() => {});

  window._pvacToggleLike = async function() {
    if (!_currentUser) { window.location.href = '${R}profil.html'; return; }
    const btn = document.getElementById('pvac-like-btn');
    if (btn) btn.disabled = true;
    try {
      const liked = await toggleLikeArticle(ARTICLE_ID, _currentUser.uid);
      _likedByMe = liked;
      const stats = await getArticleCreateurStats(ARTICLE_ID, _currentUser.uid);
      _renderCounts(stats.vues, stats.likesCount, _likedByMe);
    } catch (e) { /* silencieux */ }
    if (btn) btn.disabled = false;
  };
</script>

</body>
</html>`;
}

const RECO_LABELS = {
  fr: { decouvrirTitle: 'À découvrir aussi', mondeTitle: "Le monde au-delà de l'IA", more: 'Voir plus →',
        noImg: 'Image', loadPre: 'Charger', loadPost: 'de plus', back: 'Revenir au début',
        nextAria: "Découvrir d'autres articles", prevAria: 'Précédent', nextArrowAria: 'Suivant' },
  en: { decouvrirTitle: 'You might also like', mondeTitle: 'Beyond AI', more: 'See more →',
        noImg: 'Image', loadPre: 'Load', loadPost: 'more', back: 'Back to start',
        nextAria: 'Discover more articles', prevAria: 'Previous', nextArrowAria: 'Next' },
  es: { decouvrirTitle: 'También te puede interesar', mondeTitle: 'Más allá de la IA', more: 'Ver más →',
        noImg: 'Imagen', loadPre: 'Cargar', loadPost: 'más', back: 'Volver al inicio',
        nextAria: 'Descubrir más artículos', prevAria: 'Anterior', nextArrowAria: 'Siguiente' }
};

// Script inline des blocs de fin d'article (même principe que faqJS / tutorialJS).
// Le code est sérialisé via Function.toString(), donc il reste écrit en JS normal.
function recoJS() {
  const run = function () {
  'use strict';

  var node = document.getElementById('reco-data');
  if (!node) return;
  var D = JSON.parse(node.textContent);
  var L = D.labels || {};
  var DECOUVRIR_BATCH = 10;
  var MONDE_STEP = 7;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function safeUrl(u) {
    return /^(https?:|\/|\.\/|\.\.\/|#|index\.html)/.test(u || '') ? u : '#';
  }
  function thumb(a) {
    return a.img
      ? '<img src="' + esc(a.img) + '" alt="" loading="lazy">'
      : '<span class="reco-noimg">' + esc(L.noImg) + '</span>';
  }
  function meta(a) {
    var parts = [];
    if (a.date) parts.push(esc(a.date));
    if (a.min) parts.push(esc(a.min));
    return parts.join(' · ');
  }
  function cardHTML(a) {
    return '<a class="reco-card" href="' + safeUrl(a.url) + '">' +
      '<div class="reco-thumb">' + thumb(a) + '</div>' +
      '<div class="reco-body"><h3>' + esc(a.title) + '</h3>' +
      (a.desc ? '<p>' + esc(a.desc) + '</p>' : '') +
      '<div class="reco-meta">' + meta(a) + '</div></div></a>';
  }
  function rowHTML(a) {
    return '<a class="reco-row" href="' + safeUrl(a.url) + '">' +
      '<div class="reco-thumb">' + thumb(a) + '</div>' +
      '<div class="reco-body"><h3>' + esc(a.title) + '</h3>' +
      (a.desc ? '<p>' + esc(a.desc) + '</p>' : '') +
      '<div class="reco-meta">' + meta(a) + '</div></div></a>';
  }

  /* ── 1. À découvrir aussi ─────────────────────────────────────
     Lots de 10 en boucle. Quand il reste moins de 10 articles,
     le lot est complété par les premiers (sans doublon dans le lot). */
  var dec = D.decouvrir || [];
  var decTrack = document.getElementById('reco-track');
  var decNext = document.getElementById('reco-next');
  var decPtr = Math.min(DECOUVRIR_BATCH, dec.length); // le lot initial est rendu côté serveur

  function decNextBatch() {
    var n = dec.length;
    if (!n || !decTrack) return;
    var size = Math.min(DECOUVRIR_BATCH, n);
    var batch = [];
    for (var i = 0; i < size; i++) {
      batch.push(dec[decPtr % n]);
      decPtr++;
    }
    var more = '<a class="reco-card reco-more" href="' + safeUrl(D.blogUrl) + '"><span>' + esc(L.more) + '</span></a>';
    decTrack.innerHTML = batch.map(cardHTML).join('') + more;
    decTrack.scrollLeft = 0;
  }
  if (decNext) decNext.addEventListener('click', decNextBatch);

  document.querySelectorAll('.reco-arrow').forEach(function (b) {
    b.addEventListener('click', function () {
      if (!decTrack) return;
      decTrack.scrollBy({ left: Number(b.getAttribute('data-dir')) * decTrack.clientWidth * 0.8, behavior: 'smooth' });
    });
  });

  /* ── 2. Le monde au-delà de l'IA ──────────────────────────────
     Lots de 7 (mobile et ordinateur). Bouton « Charger X de plus »,
     X = min(7, restants). Quand tout est affiché : « Revenir au début ». */
  var mon = D.monde || [];
  var monList = document.getElementById('reco-monde-list');
  var monActions = document.getElementById('reco-monde-actions');
  var monShown = Math.min(MONDE_STEP, mon.length);

  function renderMonde() {
    if (!monList || !monActions) return;
    monList.innerHTML = mon.slice(0, monShown).map(rowHTML).join('');
    var remaining = mon.length - monShown;
    var html = '';
    if (remaining > 0) {
      html += '<button type="button" class="reco-link" data-act="more">' +
        esc(L.loadPre) + ' ' + Math.min(MONDE_STEP, remaining) + ' ' + esc(L.loadPost) + '</button>';
    }
    if (remaining === 0 && mon.length > MONDE_STEP) {
      html += '<button type="button" class="reco-link" data-act="back">' + esc(L.back) + '</button>';
    }
    monActions.innerHTML = html;
  }
  if (monActions) {
    monActions.addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-act]');
      if (!btn) return;
      if (btn.getAttribute('data-act') === 'more') {
        monShown = Math.min(monShown + MONDE_STEP, mon.length);
      } else {
        monShown = Math.min(MONDE_STEP, mon.length);
      }
      renderMonde();
    });
  }
  renderMonde();
};
  return '<script>(' + run.toString() + ')();</' + 'script>';
}

// Les articles de la collection « articles » (admin) n'ont pas de champ statut :
// ils sont publiés dès qu'ils ont un slug et un corps. Un statut explicite fait foi s'il existe.
function estArticlePublie(a) {
  return !a.statut || a.statut === 'publie';
}

// Régénération en cascade des articles : si un article d'une langue est ajouté,
// modifié ou supprimé, TOUS les articles de cette langue sont régénérés, car leurs
// blocs « À découvrir aussi » et « Le monde au-delà de l'IA » peuvent changer.
// Retourne l'ensemble des langues à régénérer.
function languesAModifiees(articles, previousState) {
  const prev = previousState || {};
  const courants = new Set(articles.map(a => String(a.id || a.slug)));
  const modifiees = new Set();
  for (const a of articles) {
    const id = String(a.id || a.slug);
    if (prev[id]?.hash !== hashDoc(a)) modifiees.add(a.langue || 'fr');
  }
  // Document supprimé : on ne connaît plus sa langue, on régénère tout
  if (Object.keys(prev).some(id => !courants.has(id))) {
    ['fr', 'en', 'es'].forEach(l => modifiees.add(l));
  }
  return modifiees;
}

// Date de tri : date_iso si présent, sinon created_at Firestore, sinon 0.
function articleSortTime(a) {
  if (a.date_iso) { const t = Date.parse(a.date_iso); if (!isNaN(t)) return t; }
  if (a.created_at?.toMillis) return a.created_at.toMillis();
  if (a.created_at?.toDate) return a.created_at.toDate().getTime();
  return 0;
}

function recoItem(a, langue) {
  return {
    title: a.title || '',
    desc: a.excerpt || '',
    url: `${R}articles/${langue}/${a.slug}/`,
    img: a.og_image || a.image || '',
    date: a.date || '',
    min: a.readTime || ''
  };
}

function recoCardServerHTML(item, L) {
  return `<a class="reco-card" href="${escHtml(item.url)}">
        <div class="reco-thumb">${item.img ? `<img src="${escHtml(item.img)}" alt="" loading="lazy">` : `<span class="reco-noimg">${L.noImg}</span>`}</div>
        <div class="reco-body"><h3>${escHtml(item.title)}</h3>${item.desc ? `<p>${escHtml(item.desc)}</p>` : ''}
        <div class="reco-meta">${[escHtml(item.date), escHtml(item.min)].filter(Boolean).join(' · ')}</div></div>
      </a>`;
}

function recoRowServerHTML(item, L) {
  return `<a class="reco-row" href="${escHtml(item.url)}">
        <div class="reco-thumb">${item.img ? `<img src="${escHtml(item.img)}" alt="" loading="lazy">` : `<span class="reco-noimg">${L.noImg}</span>`}</div>
        <div class="reco-body"><h3>${escHtml(item.title)}</h3>${item.desc ? `<p>${escHtml(item.desc)}</p>` : ''}
        <div class="reco-meta">${[escHtml(item.date), escHtml(item.min)].filter(Boolean).join(' · ')}</div></div>
      </a>`;
}

// Retourne { decouvrirHTML, mondeHTML, dataHTML } — chaînes vides si rien à afficher.
function buildRecoBlocks(article, allArticles, langue) {
  const L = RECO_LABELS[langue] || RECO_LABELS.fr;
  const pool = allArticles.filter(a =>
    (a.langue || 'fr') === langue && a.slug && a.corps_html && estArticlePublie(a) && String(a.id) !== String(article.id)
  ).sort((x, y) => articleSortTime(y) - articleSortTime(x));

  const decouvrir = pool.filter(a => a.section !== 'monde').map(a => recoItem(a, langue));
  const monde = pool.filter(a => a.section === 'monde').map(a => recoItem(a, langue));

  const BATCH = 10, STEP = 7;
  const first = decouvrir.slice(0, BATCH);

  const decouvrirHTML = decouvrir.length ? `
  <section class="reco-section" id="reco-decouvrir" aria-labelledby="reco-h-decouvrir">
    <h2 class="reco-title" id="reco-h-decouvrir">${L.decouvrirTitle}</h2>
    <div class="reco-rail">
      <button class="reco-arrow reco-prev" type="button" data-dir="-1" aria-label="${L.prevAria}">‹</button>
      <div class="reco-track" id="reco-track">
        ${first.map(i => recoCardServerHTML(i, L)).join('')}
        <a class="reco-card reco-more" href="${R}#blog"><span>${L.more}</span></a>
      </div>
      <button class="reco-arrow reco-next-arrow" type="button" data-dir="1" aria-label="${L.nextArrowAria}">›</button>
    </div>
    ${decouvrir.length > BATCH ? `<div class="reco-actions">
      <button id="reco-next" class="reco-icon-btn" type="button" aria-label="${L.nextAria}">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>
      </button>
    </div>` : ''}
  </section>` : '';

  const mondeFirst = monde.slice(0, STEP);
  const monRemaining = monde.length - mondeFirst.length;
  const mondeHTML = monde.length ? `
  <section class="reco-section reco-monde" id="reco-monde" aria-labelledby="reco-h-monde">
    <h2 class="reco-title" id="reco-h-monde">${L.mondeTitle}</h2>
    <div class="reco-list" id="reco-monde-list">
      ${mondeFirst.map(i => recoRowServerHTML(i, L)).join('')}
    </div>
    <div class="reco-monde-actions" id="reco-monde-actions">
      ${monRemaining > 0 ? `<button type="button" class="reco-link" data-act="more">${L.loadPre} ${Math.min(STEP, monRemaining)} ${L.loadPost}</button>` : ''}
    </div>
  </section>` : '';

  const data = { labels: L, blogUrl: `${R}#blog`, decouvrir, monde };
  const dataHTML = (decouvrir.length || monde.length)
    ? `<script type="application/json" id="reco-data">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`
    : '';

  const jsHTML = (decouvrir.length || monde.length) ? recoJS() : '';
  return { decouvrirHTML, mondeHTML, dataHTML, jsHTML };
}

function generateArticle(article, allArticles) {
  const {
    title, category='', emoji='📝', date='', readTime='', excerpt='',
    author='Équipe Albexia', tags=[], slug, langue='fr',
    traductions={}, corps_html='', meta_description='', og_image='', cta=null
  } = article;

  if (!slug) return null; // sécurité : jamais générer sans slug (URL invalide)

  const canonicalUrl = `${SITE_ORIGIN}/articles/${langue}/${slug}/`;

  // Construit dynamiquement le bloc hreflang : uniquement pour les langues qui
  // existent RÉELLEMENT (article FR lui-même + traductions renseignées dans
  // Firestore). On ne référence jamais une langue absente pour éviter un
  // hreflang pointant vers une page 404 — c'est ce qui pénalise le plus en SEO.
  const langueUrls = { [langue]: canonicalUrl };
  for (const [langCode, relId] of Object.entries(traductions || {})) {
    const rel = allArticles.find(a => String(a.id) === String(relId));
    if (rel && rel.slug) {
      langueUrls[langCode] = `${SITE_ORIGIN}/articles/${langCode}/${rel.slug}/`;
    }
  }
  // Le x-default pointe toujours vers la version FR si elle existe, sinon
  // vers la langue courante (cas d'un article publié directement en EN/ES
  // sans version FR — rare mais possible).
  const xDefaultUrl = langueUrls.fr || canonicalUrl;

  const hreflangTags = Object.entries(langueUrls)
    .map(([langCode, u]) => `  <link rel="alternate" hreflang="${langCode}" href="${u}" />`)
    .join('\n') + `\n  <link rel="alternate" hreflang="x-default" href="${xDefaultUrl}" />`;

  const ogLocales = { fr: 'fr_FR', en: 'en_US', es: 'es_ES' };
  const ogLocale = ogLocales[langue] || 'fr_FR';
  const ogLocaleAlternates = Object.keys(langueUrls)
    .filter(l => l !== langue)
    .map(l => `  <meta property="og:locale:alternate" content="${ogLocales[l] || l}" />`)
    .join('\n');

  const metaDesc = meta_description || excerpt.slice(0, 155);
  const ogImageTag = og_image ? `  <meta property="og:image" content="${og_image}" />\n  <meta name="twitter:image" content="${og_image}" />\n` : '';
  const ogImageJsonLd = og_image ? `,\n    "image": "${og_image}"` : '';

  const workTranslations = Object.entries(langueUrls)
    .filter(([l]) => l !== langue)
    .map(([l, u]) => `      { "@type": "Article", "inLanguage": "${l}", "url": "${u}" }`)
    .join(',\n');

  const titleTag = `${title} | Albexia`;

  const recos = buildRecoBlocks(article, allArticles, langue);

  const tagsHTML = (tags || []).map(t => `<a href="#" class="article-tag">#${t}</a>`).join('\n      ');

  // Bloc CTA de fin d'article : entièrement optionnel, personnalisable par
  // article depuis l'admin. Absent si "cta" n'est pas renseigné en Firestore
  // (pas de bloc générique par défaut, pour éviter un CTA hors-sujet).
  const ctaHTML = (cta && cta.texte && cta.lien_principal_url && cta.lien_principal_label) ? `
    <div class="analyse-cta">
      <p>${cta.texte}</p>
      <div class="analyse-cta-links">
        <a href="${cta.lien_principal_url}" class="btn-cta-primary">${cta.lien_principal_label}</a>
        ${cta.lien_secondaire_url && cta.lien_secondaire_label ? `<a href="${cta.lien_secondaire_url}" class="btn-cta-secondary">${cta.lien_secondaire_label}</a>` : ''}
      </div>
    </div>` : '';

  return `<!DOCTYPE html>
<html lang="${langue}">
<head>
  <meta charset="UTF-8" />
  <script src="${R}js/theme.js"></script>
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${titleTag}</title>
  <meta name="description" content="${metaDesc}" />
  <meta name="robots" content="index, follow" />

  <link rel="canonical" href="${canonicalUrl}" />

${hreflangTags}

  <meta property="og:title"       content="${title} | Albexia" />
  <meta property="og:description" content="${metaDesc}" />
  <meta property="og:type"        content="article" />
  <meta property="og:url"         content="${canonicalUrl}" />
${ogImageTag}  <meta property="og:locale"           content="${ogLocale}" />
${ogLocaleAlternates}
  <meta name="twitter:card"        content="summary_large_image" />
  <meta name="twitter:title"       content="${title} | Albexia" />
  <meta name="twitter:description" content="${metaDesc}" />
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Article",
    "headline": "${title}",
    "description": "${metaDesc}",
    "inLanguage": "${langue}",
    "datePublished": "${date}",
    "dateModified": "${date}",
    "author": { "@type": "Organization", "name": "Albexia" },
    "publisher": { "@type": "Organization", "name": "Albexia", "url": "${SITE_ORIGIN}" }${ogImageJsonLd},
    "mainEntityOfPage": { "@type": "WebPage", "@id": "${canonicalUrl}" }${workTranslations ? `,
    "workTranslation": [
${workTranslations}
    ]` : ''}
  }
  </script>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@300;400;500;600&family=Syne:wght@700;800&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="${R}css/style.css" />
  <link rel="stylesheet" href="${R}css/article.css" />
  <link rel="stylesheet" href="${R}css/themes.css">
</head>
<body>

${articleNavHTML(langue)}

<main class="article-main">
<div class="article-container">

  <header class="article-header">
    <div class="article-meta-top">
      <span class="article-cat fond">${escHtml(ArticleCats.libelle(category, langue))}</span>
      <span class="dot"></span>
      <span class="article-date">${date}</span>
      <span class="dot"></span>
      <span class="article-read-time">⏱ ${readTime}</span>
    </div>
    <h1 class="article-title">${title}</h1>
    <p class="article-intro">${excerpt}</p>
  </header>

  <div class="article-body">
${corps_html}
    <div class="article-tags">
      ${tagsHTML}
    </div>
${ctaHTML}
  </div>
${recos.decouvrirHTML}
${recos.mondeHTML}

</div>
</main>
${recos.dataHTML}

${footerHTML(langue)}
${recos.jsHTML}
${sharedJS()}
</body>
</html>`;
}

// ════════════════════════════════════════════════════════════
// GÉNÉRATEUR COMPARATEUR (X vs Y)
// Source : Firestore collection "comparaisons"
// Sortie : comparateur/{slug}/
//
// Chaque doc comparaison référence deux outils par slug
// (outil_a_slug / outil_b_slug). Au build, on va chercher
// note/prix/favicon/lien dans la vraie collection "outils"
// (déjà en mémoire — voir main()) pour rester synchronisé.
// Si l'outil référencé n'existe pas (pas encore indexé, ou
// volontairement hors-catalogue), on retombe sur les champs
// de fallback saisis à la main dans le doc comparaison
// (nom_fallback, emoji_fallback, lien_fallback, etc.) — la
// comparaison ne casse jamais silencieusement.
// ════════════════════════════════════════════════════════════

// Résout un "côté" (a ou b) de la comparaison : cherche l'outil
// référencé dans la collection outils (même langue si possible,
// sinon n'importe laquelle), sinon utilise le fallback manuel.
function resoudreOutilComparaison(side, comp, tools, langue) {
  const slugRef   = comp[`outil_${side}_slug`] || '';
  const nomFallback = comp[`outil_${side}_nom_fallback`] || comp[`outil_${side}_nom`] || '';
  const winnerSlug = comp.gagnant_slug || '';

  let found = null;
  if (slugRef) {
    // slugRef est toujours dérivé du nom FR (saisi une fois dans l'admin au
    // moment de choisir l'outil A/B) — jamais du nom traduit. On retrouve
    // donc d'abord la fiche FR par ce slug, puis on suit sa traduction pour
    // la langue voulue via l'id (traductions), jamais en re-slugifiant un
    // nom qui a pu changer après traduction.
    const foundFr = tools.find(t => (!t.langue || t.langue === 'fr') && slugify(t.name) === slugRef);
    if (foundFr) {
      const relId = langue !== 'fr' ? foundFr.traductions?.[langue] : null;
      const rel = relId != null ? tools.find(t => String(t.id) === String(relId)) : null;
      found = rel || foundFr;
    } else {
      // Fiche FR introuvable (rare) : dernier recours, n'importe quelle
      // langue portant ce même slug.
      found = tools.find(t => slugify(t.name) === slugRef);
    }
  }

  if (found) {
    const priceLabel = { gratuit:'Freemium', freemium:'Freemium', payant:'Payant', free:'Gratuit', paid:'Payant' }[found.price] || 'Freemium';
    return {
      nom: found.name,
      slug: slugify(found.name),
      emoji: found.emoji || '🤖',
      favicon: found.favicon || '',
      categorie: found.category || '',
      note: typeof found.note === 'number' ? found.note : (found.note ? Number(found.note) : 4.5),
      lien: found.url || comp[`outil_${side}_lien_fallback`] || '#',
      priceLabel,
      winner: slugRef === winnerSlug,
      _resolved: true,
    };
  }

  // Fallback manuel (outil pas encore indexé dans "outils")
  // Le favicon n'est jamais saisi à la main dans l'admin (pas de champ pour
  // ça) — on le dérive automatiquement du lien de secours, comme pour les
  // outils résolus, plutôt que de dépendre d'un champ qui n'existe pas.
  const lienFallback = comp[`outil_${side}_lien_fallback`] || '';
  const faviconFallback = ''; // pas de logo pour un outil non indexé : emoji affiché
  return {
    nom: nomFallback || (side === 'a' ? 'Outil A' : 'Outil B'),
    slug: slugRef || slugify(nomFallback),
    emoji: comp[`outil_${side}_emoji_fallback`] || '🤖',
    favicon: faviconFallback,
    categorie: comp[`outil_${side}_categorie_fallback`] || '',
    note: comp[`outil_${side}_note_fallback`] ? Number(comp[`outil_${side}_note_fallback`]) : 4.5,
    lien: lienFallback || '#',
    priceLabel: comp[`outil_${side}_prix_fallback`] || '',
    winner: slugRef && slugRef === winnerSlug,
    _resolved: false,
  };
}

function noteClasseComp(note) {
  if (note >= 4.7) return 'note-top';
  if (note >= 4.4) return 'note-bon';
  return 'note-ok';
}

function logoHTMLComp(outil, classeImg, classeFallback) {
  if (outil.favicon) {
    return `<img src="${outil.favicon}" alt="${outil.nom}" class="${classeImg}"
              onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">
            <span class="${classeFallback}" style="display:none">${outil.emoji}</span>`;
  }
  return `<span class="${classeFallback}">${outil.emoji}</span>`;
}

function logoInlineComp(outil) {
  return outil.favicon
    ? `<img src="${outil.favicon}" alt="${outil.nom}" onerror="this.style.display='none'">`
    : outil.emoji;
}

// ── Page listing paginée : comparateur/, comparateur/page/2/, ... ──
const COMPARATEUR_PAR_PAGE = 12;

// Réutilise les classes .paire-link/.paire-logos/.paire-vs déjà stylées dans
// css/style.css (existantes sur le site depuis l'ancien comparateur.html) —
// pas de CSS à dupliquer pour cette partie. Repli emoji si aucun favicon
// n'est disponible (ex: comparaison créée via secours sans lien renseigné).
function comparateurDuelUrl(comp) {
  const lang = comp.langue || 'fr';
  return lang === 'fr' ? `${R}comparateur/${comp.slug}/` : `${R}comparateur/${lang}/${comp.slug}/`;
}

function comparateurItemHTML(comp, tools) {
  const langue = comp.langue || 'fr';
  const a = resoudreOutilComparaison('a', comp, tools, langue);
  const b = resoudreOutilComparaison('b', comp, tools, langue);
  const logo = (outil) => outil.favicon
    ? `<img src="${outil.favicon}" alt="${outil.nom}" onerror="this.style.display='none';this.nextElementSibling.style.display='inline'"><span style="display:none">${outil.emoji}</span>`
    : `<span>${outil.emoji}</span>`;
  return `<a href="${comparateurDuelUrl(comp)}" class="paire-link">
    <div class="paire-logos">
      ${logo(a)}
      <span class="paire-vs">VS</span>
      ${logo(b)}
    </div>
    <span style="flex:1;font-size:12px">${a.nom} vs ${b.nom}</span>
    <span style="color:var(--text-dim);font-size:11px">→</span>
  </a>`;
}

// Construit le tableau TOOLS_DATA injecté au build pour le picker interactif,
// depuis la collection "outils" déjà en mémoire (zéro lecture Firestore côté
// visiteur). Seuls les outils FR sont inclus — c'est un annuaire francophone,
// et TOOLS_DATA original ne mélangeait pas les variantes de langue.
//
// triEtat : distingue "vrai" / "faux" / "jamais renseigné" plutôt que de tout
// forcer en booléen strict. Un champ jamais coché dans l'admin (undefined)
// affichait sinon une croix rouge trompeuse, identique à un vrai "non" —
// alors que "—" (inconnu) est le signal honnête tant que la donnée n'a pas
// été saisie. afficherComparaison() sait déjà gérer ce 3e état (val===true /
// val===false / sinon "—") ; seul le cast en amont ici les confondait.
function triEtat(val) {
  if (val === true) return true;
  if (val === false) return false;
  return null; // jamais renseigné
}

function buildToolsDataJSON(tools, langue = 'fr') {
  const byId = new Map(tools.filter(t => t.name).map(t => [String(t.id), t]));
  // Source = toujours les fiches FR (jamais les docs EN/ES eux-mêmes), pour
  // que le sélecteur ait une ligne par outil, quelle que soit la langue
  // active, avec un id STABLE (celui du doc FR) — indispensable pour que
  // la sélection en cours survive à un changement de langue.
  const sourcesFr = tools.filter(t => t.name && (!t.langue || t.langue === 'fr'));

  const data = sourcesFr.map(fr => {
    // Cible = le doc traduit lié via fr.traductions[langue] (référence par
    // id, jamais par nom — un nom traduit ne doit PAS casser le lien).
    // Repli automatique sur le doc FR si cette langue n'a pas encore de
    // traduction pour cet outil (jamais de trou dans TOOLS_DATA_BY_LANG).
    const relId = langue !== 'fr' ? fr.traductions?.[langue] : null;
    const rel = relId != null ? byId.get(String(relId)) : null;
    const t = rel || fr;
    return {
      id: String(fr.id), // toujours l'id FR en chaîne, stable entre les 3 langues
      name: t.name,
      emoji: t.emoji || fr.emoji || '🤖',
      favicon: t.favicon || fr.favicon || '',
      category: categoryName(t.category || fr.category || '', langue),
      description: t.description || fr.description || '',
      price: t.price || fr.price || '',
      modele_gratuit: (t.price||fr.price) ? (t.price||fr.price) === 'free' : null,
      essai_gratuit: triEtat(t.essai_gratuit ?? fr.essai_gratuit),
      duree_essai: t.duree_essai || fr.duree_essai || null,
      langues: t.langues_disponibles || fr.langues_disponibles || null,
      langue_fr: triEtat(t.interface_fr ?? fr.interface_fr),
      acces_web: triEtat(t.acces_web ?? fr.acces_web),
      generation_images: triEtat(t.generation_images ?? fr.generation_images),
      telechargement_fichiers: triEtat(t.telechargement_fichiers ?? fr.telechargement_fichiers),
      api: triEtat(t.api ?? fr.api),
      integrations: t.integrations || fr.integrations || null,
      mobile: triEtat(t.mobile ?? fr.mobile),
      ideal_pour: t.ideal_pour || fr.ideal_pour || '',
      note: typeof t.note === 'number' ? t.note
          : typeof t.rating === 'number' ? t.rating
          : typeof fr.note === 'number' ? fr.note
          : typeof fr.rating === 'number' ? fr.rating
          : null,
      lien_affilie: t.url || fr.url || '#',
      // Réutilise exactement la même logique que toolFicheUrl() (définie plus
      // haut dans ce fichier) plutôt que de dupliquer un pattern d'URL séparé.
      fiche_url: toolFicheUrl(t),
    };
  });
  return JSON.stringify(data);
}

function paginationHTML(currentPage, totalPages) {
  if (totalPages <= 1) return '';
  const pageUrl = (n) => n === 1 ? `${R}comparateur/` : `${R}comparateur/page/${n}/`;
  let links = '';

  links += currentPage > 1
    ? `<a href="${pageUrl(currentPage-1)}" class="cpl-page-link">← Précédent</a>`
    : `<span class="cpl-page-link disabled">← Précédent</span>`;

  for (let n = 1; n <= totalPages; n++) {
    links += `<a href="${pageUrl(n)}" class="cpl-page-link${n===currentPage?' active':''}">${n}</a>`;
  }

  links += currentPage < totalPages
    ? `<a href="${pageUrl(currentPage+1)}" class="cpl-page-link">Suivant →</a>`
    : `<span class="cpl-page-link disabled">Suivant →</span>`;

  return `<div class="cpl-pagination">${links}</div>`;
}

// comparaisonsTriees : déjà triées (plus récentes en premier) par l'appelant
// comparaisonsTriees : déjà triées (plus récentes en premier) par l'appelant
function generateComparateurIndexPage(comparaisonsTriees, tools, pageNum, totalPages) {
  const langue = 'fr';
  const start = (pageNum - 1) * COMPARATEUR_PAR_PAGE;
  const pageItems = comparaisonsTriees.slice(start, start + COMPARATEUR_PAR_PAGE);

  const canonicalUrl = pageNum === 1
    ? `${SITE_ORIGIN}/comparateur/`
    : `${SITE_ORIGIN}/comparateur/page/${pageNum}/`;

  const titleTag = pageNum === 1
    ? `Comparateur d'outils IA — Comparaisons détaillées | Albexia`
    : `Comparateur d'outils IA — Page ${pageNum} | Albexia`;
  const metaDesc = `Comparez jusqu'à 4 outils IA côte à côte : fonctionnalités, prix, avis. ${comparaisonsTriees.length} comparaisons détaillées sur Albexia.`;

  // Carousel "Duels populaires" et liste "Toutes les comparaisons" : générés
  // en 3 versions (fr/en/es), une par langue présente dans pageItems, chacune
  // dans un bloc <div data-lang-block="xx">. Un seul bloc est visible à la
  // fois (JS, cf. applyComparateurLangBlocks plus bas) — sans ça les 3
  // versions d'un même duel (docs Firestore distincts) s'affichaient toutes
  // en même temps, quelle que soit la langue choisie dans le sélecteur.
  const LANGS = ['fr', 'en', 'es'];

  function buildCarouselForLang(lang) {
    const items = pageItems.filter(c => (c.langue || 'fr') === lang);
    const html = items.slice(0, 10).map(c => {
      const a = resoudreOutilComparaison('a', c, tools, lang);
      const b = resoudreOutilComparaison('b', c, tools, lang);
      const logo = (outil) => outil.favicon
        ? `<img src="${outil.favicon}" alt="${outil.nom}" class="duel-logo" onerror="this.style.display='none'">`
        : `<span class="duel-logo" style="display:flex;align-items:center;justify-content:center;font-size:16px;">${outil.emoji}</span>`;
      return `<a href="${comparateurDuelUrl(c)}" class="duel-card">
      <div class="duel-tools">
        <div class="duel-tool">${logo(a)}<span class="duel-tool-name">${a.nom}</span></div>
        <span class="duel-vs">VS</span>
        <div class="duel-tool">${logo(b)}<span class="duel-tool-name">${b.nom}</span></div>
      </div>
      <span class="duel-cta" data-i18n="comparateur.seeDuel">Voir le duel →</span>
    </a>`;
    }).join('\n');
    return html || '<div class="comp-empty" data-i18n="comparateur.noDuels">Aucun duel publié pour le moment.</div>';
  }

  function buildListForLang(lang) {
    const items = pageItems.filter(c => (c.langue || 'fr') === lang);
    return items.length
      ? items.map(c => comparateurItemHTML(c, tools)).join('\n')
      : `<div class="cpl-empty" data-i18n="comparateur.noDuels">Aucune comparaison publiée pour le moment.</div>`;
  }

  const duelsCarouselBlocksHTML = LANGS.map(lang =>
    `<div class="duel-carousel" data-lang-block="${lang}" style="${lang === 'fr' ? '' : 'display:none'}">
${buildCarouselForLang(lang)}
      </div>`
  ).join('\n');

  const listBlocksHTML = LANGS.map(lang =>
    `<div class="paires-grid-seo" data-lang-block="${lang}" style="${lang === 'fr' ? '' : 'display:none'}">
${buildListForLang(lang)}
      </div>`
  ).join('\n');

  // Compte par langue pour le libellé "Toutes les comparaisons (N)",
  // recalculé côté client au changement de langue (COMPARISON_COUNTS
  // ci-dessous, injecté avec TOOLS_DATA_BY_LANG).
  const comparisonCounts = {};
  for (const lang of LANGS) comparisonCounts[lang] = comparaisonsTriees.filter(c => (c.langue || 'fr') === lang).length;

  const robotsTag = pageNum === 1 ? 'index, follow' : 'noindex, follow';
  const prevUrl = pageNum === 2 ? `${SITE_ORIGIN}/comparateur/` : `${SITE_ORIGIN}/comparateur/page/${pageNum-1}/`;
  const nextUrl = `${SITE_ORIGIN}/comparateur/page/${pageNum+1}/`;

  return `<!DOCTYPE html>
<html lang="${langue}">
<head>
  <meta charset="UTF-8" />
  <script src="${R}js/theme.js"></script>
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${titleTag}</title>
  <meta name="description" content="${metaDesc}" />
  <meta name="robots" content="${robotsTag}" />

  <link rel="canonical" href="${canonicalUrl}" />
  ${pageNum > 1 ? `<link rel="prev" href="${prevUrl}" />` : ''}
  ${pageNum < totalPages ? `<link rel="next" href="${nextUrl}" />` : ''}

  <meta property="og:title"       content="${titleTag}" />
  <meta property="og:description" content="${metaDesc}" />
  <meta property="og:type"        content="website" />
  <meta property="og:url"         content="${canonicalUrl}" />

  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500;9..144,600;9..144,700&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="${R}css/style.css" />
  <script src="${R}js/i18n.js"></script>
  <link rel="stylesheet" href="${R}css/themes.css">
</head>
<body>

${navDynamicHTML()}

<section class="comp-hero comp-hero--sober">
  <h1 data-i18n="comparateur.title">Comparateur d'outils IA</h1>
  <p data-i18n="comparateur.subtitle">Comparez jusqu'à 4 outils IA pour trouver celui qui correspond le mieux à vos besoins.</p>
</section>

<div class="comp-layout">

  <button class="comp-filters-btn" id="comp-filters-btn" aria-expanded="false">
    <span data-i18n="comparateur.filtersBtn">⚙️ Filtres &amp; outils</span>
    <span class="cfb-right"><span class="cfb-count" id="cfb-count"></span><span class="cfb-chevron">˅</span></span>
  </button>

  <aside class="comp-sidebar" id="comp-sidebar">
   <div class="sidebar-inner">
    <div class="sidebar-block">
      <div class="sidebar-block-title" data-i18n="comparateur.addTools">Ajouter des outils</div>
      <div class="comp-search">
        <span class="comp-search-icon">🔍</span>
        <input type="text" id="comp-search-input" placeholder="Rechercher un outil…" data-i18n-placeholder="comparateur.searchPlaceholder">
      </div>
      <div class="tools-picker tools-picker--sidebar" id="tools-picker"></div>
    </div>

    <div class="sidebar-block">
      <div class="sidebar-block-title" data-i18n="comparateur.quickFilters">Filtres rapides</div>

      <div class="filter-group">
        <div class="filter-label" data-i18n="comparateur.categories">Catégories</div>
        <div class="select-wrap"><select id="f-cat" onchange="applyFilters()"></select></div>
      </div>

      <div class="filter-group">
        <div class="filter-label" data-i18n="comparateur.pricing">Tarification</div>
        <label class="filter-check"><input type="checkbox" id="f-gratuit" onchange="applyFilters()"> <span data-i18n="comparateur.free">Gratuit</span></label>
        <label class="filter-check"><input type="checkbox" id="f-freemium" onchange="applyFilters()"> <span data-i18n="comparateur.freemium">Freemium</span></label>
        <label class="filter-check"><input type="checkbox" id="f-paid" onchange="applyFilters()"> <span data-i18n="comparateur.paid">Payant</span></label>
      </div>

      <div class="filter-group">
        <div class="filter-label" data-i18n="comparateur.language">Langue</div>
        <div class="select-wrap">
          <select id="f-lang" onchange="applyFilters()">
            <option value="toutes" data-i18n="comparateur.allLangs">Toutes</option>
            <option value="fr" data-i18n="comparateur.frAvailable">Français disponible</option>
            <option value="en" data-i18n="comparateur.english">Anglais</option>
          </select>
        </div>
      </div>

      <div class="filter-group">
        <div class="filter-label" data-i18n="comparateur.integrations">Intégrations</div>
        <div class="select-wrap">
          <select id="f-integrations" onchange="applyFilters()"><option value="toutes" data-i18n="comparateur.allLangs">Toutes</option></select>
        </div>
      </div>

      <button class="filter-reset" onclick="resetFilters()" data-i18n="comparateur.resetFilters">Réinitialiser les filtres</button>
    </div>

    <div class="sidebar-block sidebar-block--toggle">
      <label class="toggle-switch-wrap">
        <span class="toggle-label" data-i18n="comparateur.diffOnly">Voir uniquement les différences</span>
        <span class="toggle-switch">
          <input type="checkbox" id="diff-toggle" onchange="toggleDiffOnly()">
          <span class="toggle-track"><span class="toggle-thumb"></span></span>
        </span>
      </label>
    </div>
   </div>
  </aside>

  <main class="comp-main">

    <div class="selected-bar">
      <div class="selected-bar-inner">
        <div class="selected-chips" id="selected-chips">
          <span class="selected-hint" id="selected-hint" data-i18n="comparateur.selectHint">Sélectionnez 2 à 4 outils</span>
        </div>
        <button class="comp-btn" id="comp-btn" disabled onclick="afficherComparaison()" data-i18n="comparateur.compareBtn">Comparer →</button>
      </div>
    </div>

    <div class="comp-result" id="comp-result">
      <div class="comp-cards-row" id="comp-cards-row"></div>
      <div class="comp-table-wrap"><table class="comp-table" id="comp-table"></table></div>
      <span class="comp-reset" onclick="resetComparaison()" data-i18n="comparateur.newComparison">← Nouvelle comparaison</span>
    </div>

    <div class="paires-section">
      <div class="paires-title" data-i18n="comparateur.popularDuels">Duels populaires</div>
      <div class="duel-carousel-wrap" id="paires-grid">
${duelsCarouselBlocksHTML}
      </div>
    </div>

    <div class="reco-section">
      <div class="reco-title" data-i18n="comparateur.ourReco">Notre recommandation</div>
      <div class="reco-sub" data-i18n="comparateur.recoSub">Basée sur nos critères et les avis de la communauté.</div>
      <div class="reco-grid" id="reco-grid"></div>
    </div>

    <div class="paires-section">
      <div class="paires-title"><span data-i18n="comparateur.allComparisons">Toutes les comparaisons</span>${pageNum === 1 ? '' : ` — Page ${pageNum}`} (<span id="cpl-count">${comparisonCounts.fr}</span>)</div>
${listBlocksHTML}
      ${paginationHTML(pageNum, totalPages)}
    </div>

  </main>
</div>

${footerDynamicHTML()}
<script>
const TOOLS_DATA_BY_LANG = { fr: ${buildToolsDataJSON(tools,'fr')}, en: ${buildToolsDataJSON(tools,'en')}, es: ${buildToolsDataJSON(tools,'es')} };
const COMPARISON_COUNTS = ${JSON.stringify(comparisonCounts)};
function applyComparateurLangBlocks(code) {
  document.querySelectorAll('[data-lang-block]').forEach(el => {
    el.style.display = (el.getAttribute('data-lang-block') === code) ? '' : 'none';
  });
  const countEl = document.getElementById('cpl-count');
  if (countEl) countEl.textContent = (COMPARISON_COUNTS[code] ?? COMPARISON_COUNTS.fr ?? 0);
}
let langueActive = (typeof detecterLangue === 'function') ? detecterLangue() : 'fr';
let TOOLS_DATA = TOOLS_DATA_BY_LANG[langueActive] || TOOLS_DATA_BY_LANG.fr;
applyComparateurLangBlocks(langueActive);
function PRICE_LABEL(price){
  const labels = { fr:{freemium:'Freemium',paid:'Payant',free:'Gratuit'}, en:{freemium:'Freemium',paid:'Paid',free:'Free'}, es:{freemium:'Freemium',paid:'De pago',free:'Gratis'} };
  return (labels[langueActive]||labels.fr)[price] || price || '—';
}
// Alias de t(key, langueActive) : beaucoup de callbacks plus bas utilisent
// déjà "t" comme nom de paramètre (l'outil courant), ce qui masquerait la
// fonction i18n globale du même nom si on l'appelait directement dedans.
function tr(key){ return t(key, langueActive); }
const MAX_SELECTION = 4;
let selected = [], filteredTools = [...TOOLS_DATA];

function normaliser(s){ return (s||'').normalize('NFD').replace(/[\\u0300-\\u036f]/g,'').toLowerCase().trim(); }

function logoOrFallback(t, cls, fbCls){
  return t.favicon
    ? \`<img src="\${t.favicon}" alt="\${t.name}" class="\${cls}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><span class="\${fbCls}" style="display:none">\${t.emoji || '🤖'}</span>\`
    : \`<span class="\${fbCls}">\${t.emoji || '🤖'}</span>\`;
}

function initFilters(){
  const cats = [tr('comparateur.allCategories'), ...new Set(TOOLS_DATA.map(t=>t.category).filter(Boolean))];
  document.getElementById('f-cat').innerHTML = cats.map(c=>\`<option value="\${c}">\${c}</option>\`).join('');
}

function applyFilters(){
  const q = normaliser(document.getElementById('comp-search-input').value);
  const cat = document.getElementById('f-cat').value || tr('comparateur.allCategories');
  const lang = document.getElementById('f-lang').value;
  const wantGratuit = document.getElementById('f-gratuit').checked;
  const wantFreemium = document.getElementById('f-freemium').checked;
  const wantPaid = document.getElementById('f-paid').checked;
  const anyPrice = wantGratuit || wantFreemium || wantPaid;
  const allCatLabel = tr('comparateur.allCategories');
  filteredTools = TOOLS_DATA.filter(x=>{
    const matchCat = cat===allCatLabel || x.category===cat;
    const matchQ = !q || normaliser(x.name).includes(q) || normaliser(x.category).includes(q);
    const matchLang = lang==='toutes' || (lang==='fr' && x.langue_fr===true) || (lang==='en');
    const matchPrice = !anyPrice
      || (wantGratuit && x.price==='free')
      || (wantFreemium && x.price==='freemium')
      || (wantPaid && x.price==='paid');
    return matchCat && matchQ && matchLang && matchPrice;
  });
  renderPicker();
}

function resetFilters(){
  document.getElementById('f-cat').value = tr('comparateur.allCategories');
  document.getElementById('f-lang').value = 'toutes';
  document.getElementById('f-integrations').value = 'toutes';
  document.getElementById('f-gratuit').checked = false;
  document.getElementById('f-freemium').checked = false;
  document.getElementById('f-paid').checked = false;
  document.getElementById('comp-search-input').value = '';
  applyFilters();
}

function renderPicker(){
  document.getElementById('tools-picker').innerHTML = filteredTools.map(t=>{
    const isSel = selected.includes(t.id), isDisabled = !isSel && selected.length>=MAX_SELECTION;
    return \`<div class="picker-card\${isSel?' selected':''}\${isDisabled?' disabled':''}" onclick="toggleTool('\${t.id}')">
      \${logoOrFallback(t,'picker-logo','picker-logo-fallback')}<span class="picker-name">\${t.name}</span><span class="picker-check">✓</span>
    </div>\`;
  }).join('');
}

function toggleTool(id){
  const idx = selected.indexOf(id);
  if(idx>-1){ selected.splice(idx,1); } else if(selected.length<MAX_SELECTION){ selected.push(id); }
  renderPicker(); renderChips();
}

function renderChips(){
  const hint=document.getElementById('selected-hint');
  const chips=document.getElementById('selected-chips');
  const btn=document.getElementById('comp-btn');
  chips.querySelectorAll('.selected-chip').forEach(e=>e.remove());
  if(selected.length===0){ hint.style.display='inline'; }
  else {
    hint.style.display='none';
    selected.forEach(id=>{
      const t=TOOLS_DATA.find(x=>x.id===id); if(!t) return;
      const chip=document.createElement('div'); chip.className='selected-chip';
      const logoEl = t.favicon ? \`<img src="\${t.favicon}" alt="" style="width:14px;height:14px;border-radius:3px;object-fit:contain" onerror="this.style.display='none'">\` : t.emoji;
      chip.innerHTML=\`\${logoEl} \${t.name} <span class="chip-remove" onclick="toggleTool('\${id}')">×</span>\`;
      chips.appendChild(chip);
    });
  }
  btn.disabled=selected.length<2;
  document.getElementById('cfb-count').textContent = selected.length>0 ? selected.length : '';
}

function CRITERES_LIST(){
  return [
    [tr('comparateur.crit.description'),      x=>x.description||'—',                false],
    [tr('comparateur.crit.categorie'),        x=>x.category||'—',                   false],
    [tr('comparateur.crit.prix'),             x=>PRICE_LABEL(x.price),              false],
    [tr('comparateur.crit.modeleGratuit'),    x=>x.modele_gratuit,                  true],
    [tr('comparateur.crit.essaiGratuit'),     x=>x.essai_gratuit,                   true],
    [tr('comparateur.crit.dureeEssai'),       x=>x.duree_essai||'—',                false],
    [tr('comparateur.crit.langues'),          x=>x.langues||'—',                    false],
    [tr('comparateur.crit.supportFr'),        x=>x.langue_fr,                       true],
    [tr('comparateur.crit.accesWeb'),         x=>x.acces_web,                       true],
    [tr('comparateur.crit.generationImages'), x=>x.generation_images,               true],
    [tr('comparateur.crit.telechargement'),   x=>x.telechargement_fichiers,         true],
    [tr('comparateur.crit.api'),              x=>x.api,                             true],
    [tr('comparateur.crit.integrations'),     x=>x.integrations||'—',               false],
    [tr('comparateur.crit.mobile'),           x=>x.mobile,                          true],
    [tr('comparateur.crit.idealPour'),        x=>x.ideal_pour||'—',                 false],
    [tr('comparateur.crit.note'),             x=>x.note?x.note+'/5':'—',            false],
  ];
}

function afficherComparaison(){
  const outils=selected.map(id=>TOOLS_DATA.find(t=>t.id===id)).filter(Boolean);
  if(outils.length<2) return;
  const result=document.getElementById('comp-result');

  document.getElementById('comp-cards-row').style.setProperty('--n-tools', outils.length);
  document.getElementById('comp-cards-row').innerHTML = outils.map(t=>{
    const note = t.note && t.note>0 ? \`<div class="ct-note">★ \${t.note}/5</div>\` : \`<div class="ct-note empty">\${tr('comparateur.notRated')}</div>\`;
    return \`<div class="comp-tool-card">
      \${logoOrFallback(t,'ct-logo','ct-logo-fallback')}
      <div class="ct-name">\${t.name}</div>
      <div class="ct-cat">\${t.category||''}</div>
      \${note}
      <div class="ct-actions">
        <a href="\${t.lien_affilie}" target="_blank" rel="noopener sponsored" class="ct-btn ct-btn-primary">\${tr('comparateur.visitSite')}</a>
        <a href="\${t.fiche_url}" class="ct-btn ct-btn-secondary">\${tr('comparateur.seeSheet')}</a>
      </div>
    </div>\`;
  }).join('');

  let thead=\`<thead><tr><th>\${tr('comparateur.critColumn')}</th>\`;
  outils.forEach(t=>{ thead+=\`<th class="tool-col">\${logoOrFallback(t,'th-logo','th-logo-fallback')}\${t.name}</th>\`; });
  thead+='</tr></thead>';

  let tbody='<tbody>';
  CRITERES_LIST().forEach(([label,fn,isBool])=>{
    const vals = outils.map(fn);
    const allSame = vals.every(v => String(v)===String(vals[0]));
    tbody+=\`<tr data-diff="\${allSame?0:1}"><td class="crit-col">\${label}</td>\`;
    vals.forEach(val=>{
      if(isBool){ tbody+=val===true?'<td><span class="yes">✓</span></td>':val===false?'<td><span class="no">✗</span></td>':'<td><span class="dash">—</span></td>'; }
      else { tbody+=\`<td>\${val}</td>\`; }
    });
    tbody+='</tr>';
  });
  tbody+='</tbody>';
  document.getElementById('comp-table').innerHTML=thead+tbody;
  document.getElementById('diff-toggle').checked = false;
  document.getElementById('comp-table').classList.remove('diff-only');

  result.classList.add('show');
  closeSidebar();
  result.scrollIntoView({behavior:'smooth',block:'start'});
}

function toggleDiffOnly(){
  document.getElementById('comp-table').classList.toggle('diff-only', document.getElementById('diff-toggle').checked);
}

function resetComparaison(){
  selected=[]; renderPicker(); renderChips();
  document.getElementById('comp-result').classList.remove('show');
  window.scrollTo({top:0,behavior:'smooth'});
}

function renderReco(){
  const notes = TOOLS_DATA.filter(t=>t.note && t.note>0);
  if(notes.length===0){
    document.getElementById('reco-grid').innerHTML = \`<div class="comp-empty">\${tr('comparateur.recoSoon')}</div>\`;
    return;
  }
  const used = new Set();
  function pickBest(filterFn){
    const c = [...notes].filter(t=>!used.has(t.id) && filterFn(t)).sort((a,b)=>b.note-a.note)[0];
    if (c) used.add(c.id);
    return c;
  }
  const slots = [
    { icon:'🏆', label:tr('comparateur.reco.qualitePrix'), cls:'gold',   tool: pickBest(t=>t.price==='freemium') },
    { icon:'⭐', label:tr('comparateur.reco.noteGlobale'),  cls:'mint',   tool: pickBest(()=>true) },
    { icon:'🔗', label:tr('comparateur.reco.integrationApi'), cls:'purple', tool: pickBest(t=>t.api) },
    { icon:'🇫🇷', label:tr('comparateur.reco.meilleurFr'),  cls:'pink',   tool: pickBest(t=>t.langue_fr) },
  ].filter(s => s.tool);

  document.getElementById('reco-grid').innerHTML = slots.map(s=>\`
    <a href="\${s.tool.fiche_url}" class="reco-card">
      <span class="reco-label \${s.cls}">\${s.icon} \${s.label}</span>
      <div class="reco-tool">\${logoOrFallback(s.tool,'reco-logo','reco-fallback')}<span class="reco-tool-name">\${s.tool.name}</span></div>
    </a>\`).join('');
}

function toggleSidebar(){
  const open = document.getElementById('comp-sidebar').classList.toggle('open');
  document.getElementById('comp-filters-btn').classList.toggle('open', open);
  document.getElementById('comp-filters-btn').setAttribute('aria-expanded', open);
}
function closeSidebar(){
  document.getElementById('comp-sidebar').classList.remove('open');
  document.getElementById('comp-filters-btn').classList.remove('open');
  document.getElementById('comp-filters-btn').setAttribute('aria-expanded','false');
}
document.getElementById('comp-filters-btn').addEventListener('click', toggleSidebar);

document.getElementById('comp-search-input').addEventListener('input',applyFilters);
initFilters(); applyFilters(); renderReco();

// Crochet appelé par changerLangueGlobale() (js/i18n.js) après application
// des traductions statiques — bascule TOOLS_DATA vers l'autre langue et
// réinitialise la sélection : les IDs des outils EN/ES sont des documents
// Firestore distincts de leurs équivalents FR, donc une sélection faite
// dans une langue ne correspond à rien de fiable dans une autre.
window.onLangueChange = function(code){
  langueActive = code;
  TOOLS_DATA = TOOLS_DATA_BY_LANG[langueActive] || TOOLS_DATA_BY_LANG.fr;
  selected = [];
  document.getElementById('comp-result').classList.remove('show');
  applyComparateurLangBlocks(langueActive);
  initFilters();
  resetFilters();
  renderChips();
  renderReco();
};
</script>
${sharedJS()}
</body>
</html>`;
}

// Comparateur X vs Y : gabarit du comparateur (pas celui des articles), contenu HTML saisi dans l'admin,
// balise title et meta description saisies (aucune génération), et mêmes blocs que les articles
// Aucun article n'est affiché sur les comparatifs. Incomplet = non publié.
function generateComparaison(comp, tools, allComparaisons) {
  // Nettoie le HTML collé dans l'admin : si c'est une page complète (html/head/nav/footer),
// on ne garde que le contenu de <main>. Ajoute le H1 (= titre saisi) s'il manque.
function nettoyerCorpsComparatif(html, titre) {
  let c = String(html || '');
  const m = c.match(/<main[^>]*>([\s\S]*)<\/main>/i);
  if (m) c = m[1];
  c = c.replace(/<\/?(html|head|body)\b[^>]*>/gi, '')
       .replace(/<\/?main\b[^>]*>/gi, '')
       .replace(/<nav\b[\s\S]*?<\/nav>/gi, '')
       .replace(/<footer\b[\s\S]*?<\/footer>/gi, '')
       .replace(/<link\b[^>]*>/gi, '')
       .replace(/<script\b[^>]*\bsrc=[^>]*><\/script>/gi, '')
       .trim();
  if (!/<h1[\s>]/i.test(c) && titre) c = `<h1>${escHtml(titre)}</h1>\n${c}`;
  return c;
}

// Comparatif X vs Y : uniquement le contenu saisi dans l'admin (HTML, balise title, meta description).
  // Aucun outil sélectionné, aucun gabarit automatique. Incomplet = non publié.
  const langue = comp.langue || 'fr';
  const slug = comp.slug;
  if (!slug || !comp.meta_title || !comp.meta_description || !(comp.corps_html || '').trim()) return null;

  const langPrefix = (l) => (l === 'fr' || !l) ? '' : `${l}/`;
  const ogImage = (comp.og_image || '').trim();
  // Couverture affichée en tête de page : 16:9, pleine largeur de la colonne, coins arrondis (styles inline, sans CSS externe)
  const coverHTML = ogImage
    ? `<figure style="margin:0 0 24px"><img src="${escHtml(ogImage)}" alt="${escHtml(comp.titre || '')}" loading="eager" style="display:block;width:100%;height:auto;aspect-ratio:16/9;object-fit:cover;border-radius:12px" /></figure>`
    : '';
  const canonicalUrl = `${SITE_ORIGIN}/comparateur/${langPrefix(langue)}${slug}/`;

  const langueUrls = { [langue]: canonicalUrl };
  for (const [langCode, relId] of Object.entries(comp.traductions || {})) {
    const rel = allComparaisons.find(c => String(c.id) === String(relId));
    if (rel && rel.slug && rel.meta_title && rel.meta_description && (rel.corps_html || '').trim()) {
      langueUrls[langCode] = `${SITE_ORIGIN}/comparateur/${langPrefix(langCode)}${rel.slug}/`;
    }
  }
  const hreflangTags = Object.entries(langueUrls)
    .map(([langCode, u]) => `  <link rel="alternate" hreflang="${langCode}" href="${u}" />`)
    .join('\n') + `\n  <link rel="alternate" hreflang="x-default" href="${langueUrls.fr || canonicalUrl}" />`;
  const ogLocales = { fr: 'fr_FR', en: 'en_US', es: 'es_ES' };

  return `<!DOCTYPE html>
<html lang="${langue}">
<head>
  <meta charset="UTF-8" />
  <script src="${R}js/theme.js"></script>
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escHtml(comp.meta_title)}</title>
  <meta name="description" content="${escHtml(comp.meta_description)}" />
  <meta name="robots" content="index, follow" />
  <link rel="canonical" href="${canonicalUrl}" />
${hreflangTags}
  <meta property="og:title" content="${escHtml(comp.meta_title)}" />
  <meta property="og:description" content="${escHtml(comp.meta_description)}" />
  <meta property="og:type" content="website" />
  <meta property="og:url" content="${canonicalUrl}" />
  <meta property="og:locale" content="${ogLocales[langue] || 'fr_FR'}" />
  ${ogImage ? `<meta property="og:image" content="${escHtml(ogImage)}" />\n  <meta name="twitter:image" content="${escHtml(ogImage)}" />` : ''}
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${escHtml(comp.meta_title)}" />
  <meta name="twitter:description" content="${escHtml(comp.meta_description)}" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@300;400;500;600&family=Syne:wght@700;800&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="${R}css/style.css" />
  <link rel="stylesheet" href="${R}css/themes.css" />
</head>
<body>
${navHTML(langue)}
<main class="cp-html-body">${coverHTML}<div class="cp-html-inner">${nettoyerCorpsComparatif(comp.corps_html, comp.titre)}</div></main>
${footerHTML(langue)}
${sharedJS()}
</body>
</html>`;
}

// ════════════════════════════════════════════════════════════
// GÉNÉRATEUR NICHES (micro-niches SEO par métier)
// Source : Firestore collection "niches"
// Sortie : niches/{slug}/
//
// Seules les niches status==='publie' sont générées — un brouillon
// reste en Firestore mais n'a jamais de page HTML publique tant que
// Damon ne l'a pas validé dans l'admin, quel que soit son contenu.
// ════════════════════════════════════════════════════════════

function nicheLikeButtonHTML(slug, langue = 'fr') {
  const labels = { fr: "J'aime", en: 'Like', es: 'Me gusta' };
  const label = labels[langue] || labels.fr;
  return `<button class="like-btn" type="button" data-slug="${slug}"
    onclick="event.stopPropagation(); event.preventDefault(); window.toggleToolLike(event, this)"
    aria-label="${label}" title="${label}">♡ <span class="like-count">0</span></button>`;
}

function nicheToolCardHTML(tool) {
  const fav = tool.favicon || '';
  const note = typeof tool.note === 'number' ? tool.note : (typeof tool.rating === 'number' ? tool.rating : null);
  const slug = slugify(tool.name);
  const plan = tool.plan === 'featured' ? 'featured' : tool.plan === 'starter' ? 'starter' : 'standard';
  const langue = tool.langue || 'fr';
  const ficheUrl = `${R}tools/${plan}/${langue}/${slug}/`;
  return `<article class="niche-tool-card">
  ${nicheLikeButtonHTML(slug, langue)}
  <a href="${ficheUrl}" class="niche-tool-link">
    <div class="ntc-top">
      <img src="${fav}" alt="${tool.name}" class="ntc-logo" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">
      <span class="ntc-logo-fallback" style="display:none">${tool.emoji||'🤖'}</span>
      <span class="ntc-name">${tool.name}</span>
      ${note ? `<span class="ntc-note">★ ${note}</span>` : ''}
    </div>
    <span class="ntc-cat">${categoryName(tool.category||'', langue)}</span>
    <span class="ntc-cta">Voir la fiche →</span>
  </a>
</article>`;
}

// ── Niches multilingues (FR racine, EN/ES en sous-dossier) ───────────
// Même modèle que le comparateur : 1 doc Firestore par langue, même slug,
// reliés par `traductions` (le doc FR référence ses traductions, et
// chaque traduction référence le FR via traductions.fr).
const NICHE_L = {
  fr: {
    h1: m => `Meilleurs outils IA pour ${m}`,
    title: m => `Meilleurs outils IA pour ${m} en 2026 | Albexia`,
    defDesc: m => `Découvrez les meilleurs outils IA sélectionnés pour ${m}. Comparatif et conseils Albexia.`,
    noTools: "Aucun outil sélectionné pour l'instant.",
    conseils: 'Comment choisir ?', faq: 'Questions fréquentes', selection: 'Notre sélection',
    autres: c => `Autres métiers en ${c}`,
    explorer: 'Explorer tout le catalogue →', retour: '← Retour au catalogue', voir: 'Voir la fiche →',
  },
  en: {
    h1: m => `Best AI tools for ${m}`,
    title: m => `Best AI Tools for ${m} in 2026 | Albexia`,
    defDesc: m => `Discover the best AI tools selected for ${m}. Comparison and advice from Albexia.`,
    noTools: 'No tools selected yet.',
    conseils: 'How to choose?', faq: 'Frequently asked questions', selection: 'Our selection',
    autres: c => `More professions in ${c}`,
    explorer: 'Explore the full catalog →', retour: '← Back to catalog', voir: 'View tool →',
  },
  es: {
    h1: m => `Mejores herramientas de IA para ${m}`,
    title: m => `Mejores herramientas de IA para ${m} en 2026 | Albexia`,
    defDesc: m => `Descubre las mejores herramientas de IA seleccionadas para ${m}. Comparativa y consejos de Albexia.`,
    noTools: 'Aún no hay herramientas seleccionadas.',
    conseils: '¿Cómo elegir?', faq: 'Preguntas frecuentes', selection: 'Nuestra selección',
    autres: c => `Otras profesiones en ${c}`,
    explorer: 'Explorar todo el catálogo →', retour: '← Volver al catálogo', voir: 'Ver ficha →',
  },
};

function nicheLangue(n) { return n.langue || 'fr'; }
function nicheDocId(n)  { return String(n.id || n.slug); }

// FR → niches/{slug}/ ; EN/ES → niches/{langue}/{slug}/
function nicheDir(langue, slug) {
  return langue === 'fr' ? path.join('niches', slug) : path.join('niches', langue, slug);
}
function nicheUrl(langue, slug) {
  return `${SITE_ORIGIN}/niches/${langue === 'fr' ? '' : langue + '/'}${slug}/`;
}

// Doc FR de référence d'une niche (elle-même si FR, sinon via traductions.fr)
function nicheParentFr(n, allNiches) {
  if (nicheLangue(n) === 'fr') return n;
  const ref = n.traductions?.fr;
  if (!ref) return null;
  return allNiches.find(p => nicheLangue(p) === 'fr' && (nicheDocId(p) === String(ref) || p.slug === ref)) || null;
}

// Une niche est publiée si : slug + statut "publie". Pour EN/ES, il faut en plus
// que le FR parent soit publié ET que les champs minimaux soient remplis
// (métier + introduction) — sinon la langue n'est tout simplement pas générée.
function nicheEstPubliee(n, allNiches) {
  if (!n.slug || n.status !== 'publie') return false;
  const langue = nicheLangue(n);
  if (!NICHE_L[langue]) return false;
  if (langue === 'fr') return true;
  const parent = nicheParentFr(n, allNiches);
  return !!(parent && parent.status === 'publie' && n.metier && n.intro_ia);
}

// Carte outil localisée : nom/catégorie/lien de la fiche dans la langue de la niche
// si l'outil a une traduction (tool.traductions[langue]), sinon repli sur la fiche FR.
function nicheToolCardLocalizedHTML(tool, langue, allTools) {
  const L = NICHE_L[langue] || NICHE_L.fr;
  let loc = tool;
  if (langue !== 'fr') {
    const relId = tool.traductions?.[langue];
    const rel = relId ? allTools.find(t => String(t.id) === String(relId)) : null;
    if (rel && rel.name) loc = rel;
  }
  const locLangue = loc.langue || (loc === tool ? 'fr' : langue);
  const plan = loc.plan === 'featured' ? 'featured' : loc.plan === 'starter' ? 'starter' : 'standard';
  const slug = slugify(loc.name);
  const ficheUrl = `${R}tools/${plan}/${locLangue}/${slug}/`;
  const siteUrl = tool.url || loc.url || '';
  const fav = tool.favicon || '';
  const note = typeof tool.note === 'number' ? tool.note : (typeof tool.rating === 'number' ? tool.rating : null);
  return `<article class="niche-tool-card">
  ${nicheLikeButtonHTML(slugify(loc.name), langue)}
  <a href="${ficheUrl}" class="niche-tool-link">
    <div class="ntc-top">
      <img src="${fav}" alt="${loc.name}" class="ntc-logo" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">
      <span class="ntc-logo-fallback" style="display:none">${tool.emoji||'🤖'}</span>
      <span class="ntc-name">${loc.name}</span>
      ${note ? `<span class="ntc-note">★ ${note}</span>` : ''}
    </div>
    <span class="ntc-cat">${categoryName(loc.category || tool.category || '', langue)}</span>
    <span class="ntc-cta">${L.voir}</span>
  </a>
</article>`;
}

// tools = outils dédupliqués par nom (voir toolsUniques) ; allTools = toutes les variantes
// de langue, nécessaire pour retrouver la fiche traduite d'un outil.
function generateNichePage(niche, tools, allNiches, allTools) {
  const langue = nicheLangue(niche);
  const L = NICHE_L[langue] || NICHE_L.fr;
  const slug = niche.slug;
  if (!slug) return null;
  allTools = allTools || tools;

  const parent = nicheParentFr(niche, allNiches) || niche;

  // "tools" est déjà déduplié par nom en amont (voir toolsUniques dans main()) —
  // pas besoin de refiltrer sur la langue ici, ce qui exclurait à tort un
  // outil qui n'existerait qu'en anglais (aucune variante FR disponible).
  // On déduplique aussi outils_slugs lui-même : des niches enregistrées avant
  // le correctif de l'admin peuvent contenir le même slug plusieurs fois.
  const slugsUniques = [...new Set(niche.outils_slugs || parent.outils_slugs || [])];
  const outilsMatches = slugsUniques
    .map(s => tools.find(t => slugify(t.name) === s))
    .filter(Boolean);

  // Hreflang : uniquement les langues réellement publiées
  const langueUrls = { [langue]: nicheUrl(langue, slug) };
  if (nicheEstPubliee(parent, allNiches)) langueUrls.fr = nicheUrl('fr', parent.slug);
  for (const [langCode, relRef] of Object.entries(parent.traductions || {})) {
    if (!NICHE_L[langCode] || langCode === 'fr') continue;
    const rel = allNiches.find(n => nicheDocId(n) === String(relRef) || (nicheLangue(n) === langCode && n.slug === relRef));
    if (rel && nicheLangue(rel) === langCode && nicheEstPubliee(rel, allNiches)) {
      langueUrls[langCode] = nicheUrl(langCode, rel.slug);
    }
  }
  const { canonicalUrl, hreflangTags, ogLocale, ogLocaleAlternates } = seoHeadTags(langue, langueUrls);

  const categorie = niche.super_categorie || parent.super_categorie || '';
  const titleTag = niche.meta_title || L.title(niche.metier);
  const metaDesc = niche.meta_description || niche.intro_ia?.slice(0, 155) || L.defDesc(niche.metier);

  const toolsGridHTML = outilsMatches.length
    ? outilsMatches.map(t => nicheToolCardLocalizedHTML(t, langue, allTools)).join('\n')
    : `<p style="color:var(--text-dim);font-size:14px;">${L.noTools}</p>`;

  const conseilsHTML = niche.conseils_ia ? `<div class="niche-section">
  <div class="niche-section-title">${L.conseils}</div>
  <div class="niche-conseils">${niche.conseils_ia}</div>
</div>` : '';

  const faqItems = niche.faq || [];
  const faqHTML = faqItems.length ? `<div class="niche-section">
  <div class="niche-section-title">${L.faq}</div>
  <div class="niche-faq">
    ${faqItems.map((f, i) => `<div class="niche-faq-item" id="nfaq-${i}">
      <button class="niche-faq-question" onclick="toggleNicheFAQ(${i})">
        <span>${f.question}</span>
        <span class="niche-faq-arrow">▼</span>
      </button>
      <div class="niche-faq-answer">${f.reponse}</div>
    </div>`).join('')}
  </div>
</div>` : '';

  const faqJsonLd = faqItems.length ? `
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    "mainEntity": [
${faqItems.map(f => `      {
        "@type": "Question",
        "name": ${JSON.stringify(f.question)},
        "acceptedAnswer": { "@type": "Answer", "text": ${JSON.stringify(f.reponse.replace(/<[^>]+>/g,''))} }
      }`).join(',\n')}
    ]
  }
  </script>` : '';

  // Maillage interne : autres niches publiées, DANS LA MÊME LANGUE, de la même
  // super-catégorie (comparée via le doc FR parent pour rester fiable même si
  // la catégorie est traduite différemment d'une niche à l'autre).
  const nichesLiees = allNiches.filter(n => {
    if (nicheLangue(n) !== langue || n.slug === slug) return false;
    if (!nicheEstPubliee(n, allNiches)) return false;
    const p = nicheParentFr(n, allNiches);
    return !!p && p.super_categorie === parent.super_categorie;
  }).slice(0, 8);
  const relatedHTML = nichesLiees.length ? `<div class="niche-section">
  <div class="niche-section-title">${L.autres(categorie)}</div>
  <div class="niche-related">
    ${nichesLiees.map(n => `<a href="${R}niches/${langue === 'fr' ? '' : langue + '/'}${n.slug}/" class="niche-related-link">${n.metier}</a>`).join('')}
  </div>
</div>` : '';

  const articleJsonLd = `
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Article",
    "headline": ${JSON.stringify(L.h1(niche.metier))},
    "description": ${JSON.stringify(metaDesc)},
    "inLanguage": "${langue}",
    "author": { "@type": "Organization", "name": "Albexia" },
    "publisher": { "@type": "Organization", "name": "Albexia", "url": "${SITE_ORIGIN}" },
    "mainEntityOfPage": { "@type": "WebPage", "@id": "${canonicalUrl}" }
  }
  </script>`;

  return `<!DOCTYPE html>
<html lang="${langue}">
<head>
  <meta charset="UTF-8" />
  <script src="${R}js/theme.js"></script>
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${titleTag}</title>
  <meta name="description" content="${metaDesc}" />
  <meta name="robots" content="index, follow" />

  <link rel="canonical" href="${canonicalUrl}" />
${hreflangTags}

  <meta property="og:title"       content="${titleTag}" />
  <meta property="og:description" content="${metaDesc}" />
  <meta property="og:type"        content="website" />
  <meta property="og:url"         content="${canonicalUrl}" />
  <meta property="og:locale"      content="${ogLocale}" />
${ogLocaleAlternates}
${articleJsonLd}
${faqJsonLd}
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500;9..144,600;9..144,700&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="${R}css/style.css" />
  <link rel="stylesheet" href="${R}css/niche.css" />
  <link rel="stylesheet" href="${R}css/themes.css">
</head>
<body>

${navHTML(langue)}

<section class="niche-hero">
  <div class="niche-hero-glow"></div>
  <div class="niche-badge">${categorie}</div>
  <h1>${L.h1(niche.metier)}</h1>
  <p>${niche.intro_ia || ''}</p>
</section>

<div class="niche-section">
  <div class="niche-section-title">${L.selection} (${outilsMatches.length})</div>
  <div class="niche-tools-grid">
${toolsGridHTML}
  </div>
</div>

${conseilsHTML}

${faqHTML}

${relatedHTML}

<div class="niche-cta-wrap">
  <a href="${R}#tools" class="niche-cta-btn">${L.explorer}</a>
</div>


${footerHTML(langue)}
${faqHTML ? '<script>function toggleNicheFAQ(i){document.getElementById("nfaq-"+i).classList.toggle("open");}</script>' : ''}
<script src="${R}js/tool-likes.js"></script>
${sharedJS()}
</body>
</html>`;
}

// ════════════════════════════════════════════════════════════
// GLOSSAIRE IA (pages dédiées /glossaire/{slug}/, cibles Position 0)
// ════════════════════════════════════════════════════════════
// Réutilise les classes .niche-* existantes (niche.css) — aucun nouveau
// fichier CSS nécessaire. Seuls le badge de niveau et les 2 callouts
// (définition flash / erreur fréquente) ont un <style> scopé en page.

const GLOSSAIRE_NIVEAUX = {
  debutant:      { emoji: '🌱', label: 'Débutant',      couleur: '#34D399' },
  intermediaire: { emoji: '🌿', label: 'Intermédiaire', couleur: '#E8B84B' },
  avance:        { emoji: '🌳', label: 'Avancé',        couleur: '#60A5FA' },
};

function glossaireNiveauBadgeHTML(niveau) {
  const n = GLOSSAIRE_NIVEAUX[niveau] || GLOSSAIRE_NIVEAUX.debutant;
  return `<span class="glossaire-niveau-badge" style="color:${n.couleur};border-color:${n.couleur}66;background:${n.couleur}1a">${n.emoji} ${n.label}</span>`;
}

function generateGlossaireHub(termes, tools) {
  const langue = 'fr';
  const canonicalUrl = `${SITE_ORIGIN}/glossaire/`;
  const titleTag = `Glossaire IA — Tous les termes de l'intelligence artificielle expliqués | Albexia`;
  const metaDesc = `Définitions claires des termes de l'IA : LLM, prompt, agent IA, RAG... Comprenez le vocabulaire de l'intelligence artificielle en français.`;

  // Données embarquées statiquement — plus de fetch() séparé, donc plus de
  // risque de casse si un fichier JSON bouge d'endroit. Chaque terme est
  // enrichi avec le libellé + lien réel de ses outils, résolus une fois ici.
  const dataJS = termes.map(t => {
    const outilsResolus = (t.outils || [])
      .map(s => tools.find(x => slugify(x.name) === s))
      .filter(Boolean)
      .map(tool => {
        const plan = tool.plan === 'featured' ? 'featured' : tool.plan === 'starter' ? 'starter' : 'standard';
        return { nom: tool.name, url: `${R}tools/${plan}/${tool.langue||'fr'}/${slugify(tool.name)}/` };
      });
    return {
      terme_fr: t.terme,
      terme_en: t.terme_en || '',
      terme_es: t.terme_es || '',
      slug: t.slug,
      lettre: (t.lettre || t.terme?.[0] || '').toUpperCase(),
      niveau: t.niveau || 'debutant',
      definition_fr: t.definitionFlash || '',
      definition_en: t.definitionFlash_en || '',
      definition_es: t.definitionFlash_es || '',
      exemple_fr: t.exemple || '',
      exemple_en: t.exemple_en || '',
      exemple_es: t.exemple_es || '',
      outils: outilsResolus,
      publie: t.status === 'publie',
      publie_en: t.status === 'publie' && !!t.terme_en && !!t.definitionFlash_en,
      publie_es: t.status === 'publie' && !!t.terme_es && !!t.definitionFlash_es,
    };
  });

  return `<!DOCTYPE html>
<html lang="${langue}">
<head>
  <meta charset="UTF-8" />
  <script src="${R}js/theme.js"></script>
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${titleTag}</title>
  <meta name="description" content="${metaDesc}" />
  <meta name="robots" content="index, follow" />
  <link rel="canonical" href="${canonicalUrl}" />
  <meta property="og:title" content="${titleTag}" />
  <meta property="og:description" content="${metaDesc}" />
  <meta property="og:type" content="website" />
  <meta property="og:url" content="${canonicalUrl}" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500;9..144,600;9..144,700&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="${R}css/style.css" />
  <style>
    .glossaire-hero{padding:64px 32px 48px; text-align:center; max-width:1100px; margin:0 auto; position:relative;}
    .glossaire-hero::before{content:''; position:absolute; top:0; left:50%; transform:translateX(-50%); width:600px; height:300px; pointer-events:none;}
    .glossaire-badge{display:inline-flex; align-items:center; gap:8px; background:var(--surface); border:1px solid var(--border-strong); color:var(--text); font-size:12px; font-weight:600; padding:5px 16px; border-radius:20px; margin-bottom:24px; letter-spacing:0.08em; text-transform:uppercase;}
    .glossaire-hero h1{font-family:var(--serif); font-size:clamp(32px,5vw,56px); font-weight:600; line-height:1.05; letter-spacing:-0.02em; margin-bottom:16px;}
    .glossaire-hero h1 .grad-purple{color:var(--text);}
    .glossaire-hero p{font-size:16px; color:var(--text-muted); max-width:480px; margin:0 auto 32px; font-weight:300; line-height:1.7;}
    .terme-jour-wrap{max-width:1100px; margin:0 auto; padding:0 32px 28px;}
    .terme-jour{background:var(--surface); border:1px solid var(--border); border-radius:var(--radius); padding:24px 28px; display:flex; align-items:flex-start; gap:20px;}
    .terme-jour-ico{font-size:32px; flex-shrink:0; line-height:1;}
    .terme-jour-label{font-size:10px; font-weight:700; letter-spacing:0.1em; text-transform:uppercase; color:var(--muted); margin-bottom:4px;}
    .terme-jour-nom{font-family:var(--serif); font-size:20px; font-weight:600; margin-bottom:6px;}
    .terme-jour-def{font-size:13px; color:var(--text-muted); line-height:1.6; font-weight:300;}
    .glossaire-controls{max-width:1100px; margin:0 auto; padding:0 32px 28px;}
    .glossaire-search-wrap{position:relative; margin-bottom:16px;}
    .glossaire-search-icon{position:absolute; left:16px; top:50%; transform:translateY(-50%); color:var(--text-dim); font-size:17px; pointer-events:none;}
    .glossaire-search{width:100%; padding:14px 16px 14px 48px; background:var(--bg2); border:1px solid var(--border); color:var(--text); font-size:14px; border-radius:var(--radius); font-family:var(--sans); outline:none; transition:border-color .2s;}
    .glossaire-search::placeholder{color:var(--text-dim);}
    .glossaire-search:focus{border-color:var(--text);}
    .alpha-nav{display:flex; gap:3px; flex-wrap:wrap;}
    .alpha-btn{width:30px; height:30px; display:flex; align-items:center; justify-content:center; font-size:12px; font-weight:600; border:1px solid var(--border); border-radius:var(--radius-sm); background:transparent; color:var(--text-muted); cursor:pointer; font-family:var(--sans); transition:all .15s;}
    .alpha-btn:hover{border-color:var(--text); color:var(--text); background:rgba(255,255,255,0.08);}
    .alpha-btn.has-terms{color:var(--text);}
    .alpha-btn.inactive{opacity:0.3; cursor:default; pointer-events:none;}
    .niveau-filters{display:flex; gap:6px; flex-wrap:wrap; margin-top:12px;}
    .niveau-filter{padding:5px 14px; font-size:12px; font-weight:500; border:1px solid var(--border); border-radius:20px; background:transparent; color:var(--text-muted); cursor:pointer; font-family:var(--sans); transition:all .15s;}
    .niveau-filter:hover{border-color:var(--text); color:var(--text);}
    .niveau-filter.active{background:var(--text); border-color:var(--text); color:var(--bg);}
    .niveau-filter[data-niveau="debutant"].active{background:rgba(52,211,153,0.1); border-color:rgba(52,211,153,0.4); color:var(--accent2);}
    .niveau-filter[data-niveau="intermediaire"].active{background:rgba(232,184,75,0.1); border-color:rgba(232,184,75,0.4); color:var(--accent-amber);}
    .niveau-filter[data-niveau="avance"].active{background:var(--bg3); border-color:var(--border-hover); color:var(--text);}
    .glossaire-body{max-width:1100px; margin:0 auto; padding:0 32px 64px;}
    .letter-section{margin-bottom:40px;}
    .letter-anchor{display:flex; align-items:center; gap:16px; margin-bottom:16px;}
    .letter-char{font-family:var(--serif); font-size:36px; font-weight:600; color:var(--text); line-height:1; min-width:36px;}
    .letter-line{flex:1; height:1px; background:var(--border);}
    .terms-list{display:grid; grid-template-columns:repeat(auto-fill,minmax(320px,1fr)); gap:10px;}
    .term-card{background:var(--surface); border:1px solid var(--border); border-radius:var(--radius); padding:18px 20px; transition:all .2s; position:relative;}
    .term-card:hover{border-color:var(--text);}
    .term-head{display:flex; align-items:flex-start; justify-content:space-between; gap:12px; margin-bottom:8px;}
    .term-nom{font-family:var(--serif); font-size:15px; font-weight:600;}
    .term-nom-link{color:var(--text); text-decoration:none;}
    .term-nom-link:hover{color:var(--accent);}
    .term-niveau{font-size:10px; font-weight:600; letter-spacing:0.06em; text-transform:uppercase; padding:2px 8px; border-radius:var(--radius-sm); flex-shrink:0;}
    .niveau-debutant{background:rgba(52,211,153,0.1); color:var(--accent2); border:1px solid rgba(52,211,153,0.2);}
    .niveau-intermediaire{background:rgba(232,184,75,0.1); color:var(--accent-amber); border:1px solid rgba(232,184,75,0.2);}
    .niveau-avance{background:var(--bg3); color:var(--text-muted); border:1px solid var(--border);}
    .term-def{font-size:13px; color:var(--text-muted); line-height:1.6; font-weight:300; margin-bottom:10px;}
    .term-toggle{font-size:11px; color:var(--text); background:none; border:none; cursor:pointer; font-family:var(--sans); padding:0; margin-bottom:0; transition:color .15s;}
    .term-toggle:hover{color:var(--text); text-decoration:underline;}
    .term-extra{display:none; margin-top:12px; padding-top:12px; border-top:1px solid var(--border);}
    .term-extra.open{display:block;}
    .term-exemple{font-size:12px; color:var(--text-dim); line-height:1.6; font-style:italic; margin-bottom:10px; padding:10px 14px; background:var(--bg3); border-radius:var(--radius-sm); border-left:2px solid rgba(255,107,157,0.4);}
    .term-exemple strong{font-weight:500; color:var(--text);}
    .term-outils{display:flex; gap:6px; flex-wrap:wrap; margin-bottom:10px;}
    .term-outil-tag{font-size:11px; padding:3px 10px; background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.2); border-radius:var(--radius-sm); color:#fff; text-decoration:none; transition:all .15s;}
    .term-outil-tag:hover{background:rgba(255,255,255,0.12);}
    .term-fiche-link{display:inline-block; font-size:11px; font-weight:600; color:var(--accent2); text-decoration:none;}
    .term-fiche-link:hover{text-decoration:underline;}
    .term-brouillon-tag{font-size:10px; color:var(--text-dim); font-style:italic;}
    .glossaire-cta{max-width:1100px; margin:0 auto 16px; padding:0 32px;}
    .glossaire-cta-card{background:var(--surface); border:1px solid var(--border); border-radius:var(--radius); padding:24px 28px; display:flex; align-items:center; justify-content:space-between; gap:20px; flex-wrap:wrap;}
    .glossaire-cta-text{font-size:14px; font-weight:500;}
    .glossaire-cta-text span{color:var(--text-muted); font-weight:300; display:block; font-size:12px; margin-top:2px;}
    .glossaire-cta-tools{display:flex; gap:8px; flex-wrap:wrap;}
    .cta-tool-btn{padding:7px 16px; font-size:12px; font-weight:500; border:1px solid var(--border); border-radius:var(--radius-sm); background:transparent; color:var(--text-muted); cursor:pointer; font-family:var(--sans); transition:all .2s; text-decoration:none;}
    .cta-tool-btn:hover{border-color:var(--text); color:#fff; background:rgba(255,255,255,0.06);}
    .no-results{text-align:center; padding:64px 32px; color:var(--text-muted); font-size:15px;}
    .no-results .no-results-ico{font-size:40px; margin-bottom:12px;}
    html,body{overflow-x:hidden; width:100%; position:relative;}
    @media (max-width:768px){
      .glossaire-hero,.terme-jour-wrap,.glossaire-controls,.glossaire-body,.glossaire-cta{padding-left:20px; padding-right:20px;}
      .glossaire-hero::before{width:100%; height:200px;}
      .glossaire-hero div[style*="display:flex"]{flex-direction:column; gap:20px!important;}
      .terms-list{grid-template-columns:1fr;}
      .terme-jour{flex-direction:column; align-items:center; text-align:center; background:var(--surface); border:1px solid var(--border);}
      .glossaire-cta-card{flex-direction:column; text-align:center; background:var(--surface);}
      .glossaire-cta-tools{justify-content:center; width:100%;}
      .cta-tool-btn{flex:1; text-align:center;}
    }
  </style>
  <link rel="stylesheet" href="${R}css/themes.css">
</head>
<body>

${navDynamicHTML()}

<script src="${R}js/i18n.js"></script>

<section class="glossaire-hero">
  <div class="glossaire-badge" data-i18n="glossaire.badge">📖 Référence IA</div>
  <h1 data-i18n-html="glossaire.title">Glossaire de <span class="grad-purple">l'IA</span></h1>
  <p data-i18n="glossaire.subtitle">Tous les termes de l'intelligence artificielle expliqués simplement — pour débutants et professionnels.</p>
  <div style="display:flex;gap:32px;justify-content:center;margin-top:32px;padding-top:28px;border-top:1px solid var(--border)">
    <div>
      <div style="font-family:var(--serif);font-size:28px;font-weight:600;color:var(--text)">${dataJS.length}</div>
      <div style="font-size:12px;color:var(--text-muted);margin-top:2px" data-i18n="glossaire.statTerms">termes définis</div>
    </div>
    <div>
      <div style="font-family:var(--serif);font-size:28px;font-weight:600;color:var(--text)">3</div>
      <div style="font-size:12px;color:var(--text-muted);margin-top:2px" data-i18n="glossaire.statLevels">niveaux</div>
    </div>
    <div>
      <div style="font-family:var(--serif);font-size:28px;font-weight:600;color:var(--text)" id="glossaire-lang-badge">FR</div>
      <div style="font-size:12px;color:var(--text-muted);margin-top:2px" data-i18n="glossaire.statLang">3 langues</div>
    </div>
  </div>
</section>

<div class="terme-jour-wrap">
  <div class="terme-jour" id="terme-jour">
    <div class="terme-jour-ico">💡</div>
    <div>
      <div class="terme-jour-label" data-i18n="glossaire.termOfDay">Terme du jour</div>
      <div class="terme-jour-nom" id="tdj-nom">Chargement…</div>
      <div class="terme-jour-def" id="tdj-def"></div>
    </div>
  </div>
</div>

<div class="glossaire-controls">
  <div class="glossaire-search-wrap">
    <span class="glossaire-search-icon">🔍</span>
    <input type="text" class="glossaire-search" id="glossaire-search" placeholder="Rechercher un terme… (ex: LLM, prompt, token)" data-i18n-placeholder="glossaire.searchPlaceholder">
  </div>
  <div class="alpha-nav" id="alpha-nav"></div>
  <div class="niveau-filters">
    <button class="niveau-filter active" data-niveau="Tous" data-i18n="glossaire.levelAll">Tous les niveaux</button>
    <button class="niveau-filter" data-niveau="debutant" data-i18n="glossaire.levelBeginner">🌱 Débutant</button>
    <button class="niveau-filter" data-niveau="intermediaire" data-i18n="glossaire.levelIntermediate">🌿 Intermédiaire</button>
    <button class="niveau-filter" data-niveau="avance" data-i18n="glossaire.levelAdvanced">🌳 Avancé</button>
  </div>
</div>

<div class="glossaire-cta">
  <div class="glossaire-cta-card">
    <div class="glossaire-cta-text">
      <span data-i18n="glossaire.ctaText">Vous découvrez l'IA ? Commencez gratuitement.</span>
      <span data-i18n="glossaire.ctaSub">Ces outils ont un plan gratuit — aucune carte requise.</span>
    </div>
    <div class="glossaire-cta-tools">
      <a class="cta-tool-btn" href="https://chat.openai.com" target="_blank" rel="noopener">ChatGPT →</a>
      <a class="cta-tool-btn" href="https://writesonic.com" target="_blank" rel="noopener">Writesonic →</a>
      <a class="cta-tool-btn" href="https://canva.com" target="_blank" rel="noopener">Canva IA →</a>
    </div>
  </div>
</div>

<div class="glossaire-body" id="glossaire-body"><!-- injecté par JS --></div>

${footerDynamicHTML()}

<script>
'use strict';
const allTermes = ${JSON.stringify(dataJS)};
let activeNiveau = 'Tous';
let activeLettre = null;
let searchQuery = '';
let langueActive = (typeof detecterLangue === 'function') ? detecterLangue() : 'fr';
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');

function champ(t, base, langue) {
  return t[base + '_' + langue] || t[base + '_fr'];
}
const CARD_LABELS = {
  fr: { voirExemple:'▼ Voir exemple', masquerExemple:'▲ Masquer l\\'exemple', fiche:'Voir la fiche complète →', bientot:'Fiche détaillée bientôt disponible', exemple:'💡 Exemple :', aucun:'Aucun terme trouvé pour', essayez:'Essayez un autre mot-clé ou', reinit:'réinitialisez les filtres' },
  en: { voirExemple:'▼ See example', masquerExemple:'▲ Hide example', fiche:'See full entry →', bientot:'Detailed entry coming soon', exemple:'💡 Example:', aucun:'No term found for', essayez:'Try another keyword or', reinit:'reset the filters' },
  es: { voirExemple:'▼ Ver ejemplo', masquerExemple:'▲ Ocultar ejemplo', fiche:'Ver ficha completa →', bientot:'Ficha detallada próximamente', exemple:'💡 Ejemplo:', aucun:'Ningún término encontrado para', essayez:'Prueba otra palabra clave o', reinit:'reinicia los filtros' },
};
function cardLabel(key, langue) { return (CARD_LABELS[langue] && CARD_LABELS[langue][key]) || CARD_LABELS.fr[key]; }

function initTermeDuJour() {
  const idx = new Date().getDate() % allTermes.length;
  const t = allTermes[idx];
  document.getElementById('tdj-nom').textContent = champ(t, 'terme', langueActive);
  document.getElementById('tdj-def').textContent = champ(t, 'definition', langueActive);
}
function initAlpha() {
  const lettresPresentes = new Set(allTermes.map(t => t.lettre));
  const nav = document.getElementById('alpha-nav');
  nav.innerHTML = ALPHABET.map(l => {
    const has = lettresPresentes.has(l);
    return '<button class="alpha-btn' + (has ? ' has-terms' : ' inactive') + '" data-lettre="' + l + '">' + l + '</button>';
  }).join('');
  nav.querySelectorAll('.alpha-btn.has-terms').forEach(btn => {
    btn.addEventListener('click', () => {
      activeLettre = activeLettre === btn.dataset.lettre ? null : btn.dataset.lettre;
      searchQuery = '';
      document.getElementById('glossaire-search').value = '';
      nav.querySelectorAll('.alpha-btn').forEach(b => { b.style.background=''; b.style.borderColor=''; b.style.color=''; });
      if (activeLettre) { btn.style.background='rgba(255,255,255,0.12)'; btn.style.borderColor='var(--text)'; btn.style.color='var(--text)'; }
      renderGlossaire();
      if (activeLettre) { const s = document.getElementById('section-'+activeLettre); if (s) s.scrollIntoView({behavior:'smooth',block:'start'}); }
    });
  });
}
function initNiveaux() {
  document.querySelectorAll('.niveau-filter').forEach(btn => {
    btn.addEventListener('click', () => {
      activeNiveau = btn.dataset.niveau;
      document.querySelectorAll('.niveau-filter').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      renderGlossaire();
    });
  });
}
function initSearch() {
  document.getElementById('glossaire-search').addEventListener('input', e => {
    searchQuery = normaliser(e.target.value);
    activeLettre = null;
    document.querySelectorAll('.alpha-btn').forEach(b => { b.style.background=''; b.style.borderColor=''; b.style.color=''; });
    renderGlossaire();
  });
}
function normaliser(str) { return str.normalize('NFD').replace(/[\\u0300-\\u036f]/g,'').toLowerCase().trim(); }
function filtrerTermes() {
  let termes = [...allTermes];
  if (activeNiveau !== 'Tous') termes = termes.filter(t => t.niveau === activeNiveau);
  if (activeLettre) termes = termes.filter(t => t.lettre === activeLettre);
  if (searchQuery) termes = termes.filter(t =>
    normaliser(champ(t, 'terme', langueActive)).includes(searchQuery) ||
    normaliser(champ(t, 'definition', langueActive)).includes(searchQuery)
  );
  return termes;
}
function niveauLabel(n) {
  const labels = {
    fr: { debutant:'Débutant', intermediaire:'Intermédiaire', avance:'Avancé' },
    en: { debutant:'Beginner', intermediaire:'Intermediate', avance:'Advanced' },
    es: { debutant:'Principiante', intermediaire:'Intermedio', avance:'Avanzado' },
  };
  return (labels[langueActive] && labels[langueActive][n]) || labels.fr[n] || n;
}
function renderGlossaire() {
  const termes = filtrerTermes();
  const body = document.getElementById('glossaire-body');
  if (!termes.length) {
    body.innerHTML = '<div class="no-results"><div class="no-results-ico">🔍</div><p>'+cardLabel('aucun',langueActive)+' "<strong>'+(searchQuery||activeLettre||activeNiveau)+'</strong>".</p><p style="margin-top:8px;font-size:13px">'+cardLabel('essayez',langueActive)+' <a href="#" onclick="resetFilters();return false;" style="color:#a8a3ff">'+cardLabel('reinit',langueActive)+'</a>.</p></div>';
    return;
  }
  const byLetter = {};
  termes.forEach(t => { (byLetter[t.lettre] ||= []).push(t); });
  body.innerHTML = Object.keys(byLetter).sort().map(l =>
    '<div class="letter-section" id="section-'+l+'"><div class="letter-anchor"><span class="letter-char">'+l+'</span><span class="letter-line"></span></div><div class="terms-list">'+byLetter[l].map(termCardHTML).join('')+'</div></div>'
  ).join('');
  body.querySelectorAll('.term-toggle').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const extra = btn.nextElementSibling;
      const isOpen = extra.classList.toggle('open');
      btn.textContent = isOpen ? cardLabel('masquerExemple',langueActive) : cardLabel('voirExemple',langueActive);
    });
  });
}
function ficheHref(t, langue) {
  return langue === 'fr' ? '/glossaire/'+t.slug+'/' : '/glossaire/'+t.slug+'/'+langue+'/';
}
function estPubliePourLangue(t, langue) {
  return langue === 'fr' ? t.publie : (langue === 'en' ? t.publie_en : t.publie_es);
}
function termCardHTML(t) {
  const nomTxt = champ(t, 'terme', langueActive);
  const defTxt = champ(t, 'definition', langueActive);
  const exTxt  = champ(t, 'exemple', langueActive);
  const dispoDansLangue = estPubliePourLangue(t, langueActive);
  const href = ficheHref(t, langueActive);
  const outilsHTML = t.outils.length ? '<div class="term-outils">'+t.outils.map(o => '<a href="'+o.url+'" class="term-outil-tag">'+o.nom+'</a>').join('')+'</div>' : '';
  const ficheLink = dispoDansLangue ? '<a href="'+href+'" class="term-fiche-link">'+cardLabel('fiche',langueActive)+'</a>' : '<span class="term-brouillon-tag">'+cardLabel('bientot',langueActive)+'</span>';
  const nomHTML = dispoDansLangue ? '<a href="'+href+'" class="term-nom-link">'+nomTxt+'</a>' : nomTxt;
  const exempleHTML = exTxt
    ? '<button class="term-toggle">'+cardLabel('voirExemple',langueActive)+'</button><div class="term-extra"><div class="term-exemple"><strong>'+cardLabel('exemple',langueActive)+'</strong> '+exTxt+'</div>'+outilsHTML+ficheLink+'</div>'
    : (outilsHTML + ficheLink);
  return '<div class="term-card"><div class="term-head"><div class="term-nom">'+nomHTML+'</div><span class="term-niveau niveau-'+t.niveau+'">'+niveauLabel(t.niveau)+'</span></div><p class="term-def">'+defTxt+'</p>'+exempleHTML+'</div>';
}
function resetFilters() {
  activeNiveau='Tous'; activeLettre=null; searchQuery='';
  document.getElementById('glossaire-search').value='';
  document.querySelectorAll('.niveau-filter').forEach(b => b.classList.remove('active'));
  document.querySelector('.niveau-filter[data-niveau="Tous"]').classList.add('active');
  document.querySelectorAll('.alpha-btn').forEach(b => { b.style.background=''; b.style.borderColor=''; b.style.color=''; });
  renderGlossaire();
}
window.resetFilters = resetFilters;

// Crochet appelé par changerLangueGlobale() (js/i18n.js) après avoir
// appliqué les traductions statiques (data-i18n) — régénère le contenu
// dynamique (terme du jour + cartes) dans la nouvelle langue.
window.onLangueChange = function(code) {
  langueActive = code;
  const badge = document.getElementById('glossaire-lang-badge');
  if (badge) badge.textContent = code.toUpperCase();
  initTermeDuJour();
  renderGlossaire();
};

const badgeInit = document.getElementById('glossaire-lang-badge');
if (badgeInit) badgeInit.textContent = langueActive.toUpperCase();
initTermeDuJour(); initAlpha(); initNiveaux(); initSearch(); renderGlossaire();
</script>
${sharedJS()}
</body>
</html>`;
}

const GLOSSAIRE_TERME_LABELS = {
  fr: { outils:"🛠️ Outils IA pour pratiquer", pourquoi:"🎯 Pourquoi c'est important", enPratique:"⚙️ En pratique", exemple:"💡 Exemple concret", erreur:"Erreur fréquente :", faq:"❓ Questions fréquentes", connexes:"🔗 Termes connexes", retour:"← Retour au glossaire complet", ogSuffix:"Glossaire IA Albexia" },
  en: { outils:"🛠️ AI tools to practice with", pourquoi:"🎯 Why it matters", enPratique:"⚙️ In practice", exemple:"💡 Concrete example", erreur:"Common mistake:", faq:"❓ Frequently asked questions", connexes:"🔗 Related terms", retour:"← Back to the full glossary", ogSuffix:"Albexia AI Glossary" },
  es: { outils:"🛠️ Herramientas IA para practicar", pourquoi:"🎯 Por qué es importante", enPratique:"⚙️ En la práctica", exemple:"💡 Ejemplo concreto", erreur:"Error frecuente:", faq:"❓ Preguntas frecuentes", connexes:"🔗 Términos relacionados", retour:"← Volver al glosario completo", ogSuffix:"Glosario IA Albexia" },
};

// Lit un champ traduit avec repli FR : le FR n'a pas de suffixe dans
// Firestore (terme.terme, terme.definitionFlash...), EN/ES sont
// suffixés (terme.terme_en, terme.definitionFlash_es...).
function champTerme(terme, base, langue) {
  if (langue === 'fr') return terme[base] || '';
  return terme[base + '_' + langue] || terme[base] || '';
}

function generateGlossaireTermePage(terme, tools, allTermes, langue = 'fr') {
  const slug = terme.slug;
  if (!slug) return null;
  const L = GLOSSAIRE_TERME_LABELS[langue] || GLOSSAIRE_TERME_LABELS.fr;

  const nomTerme = champTerme(terme, 'terme', langue);
  const defFlash = champTerme(terme, 'definitionFlash', langue) || champTerme(terme, 'definition', langue);
  const exemple = champTerme(terme, 'exemple', langue);
  const pourquoiImportant = champTerme(terme, 'pourquoiImportant', langue);
  const enPratique = champTerme(terme, 'enPratique', langue);
  const erreurFrequente = champTerme(terme, 'erreurFrequente', langue);
  const faqItems = (langue !== 'fr' && terme[`faq_${langue}`]?.length) ? terme[`faq_${langue}`] : (terme.faq || []);

  // URLs par langue disponibles pour ce terme — FR toujours à la racine
  // du slug (URL historique inchangée), EN/ES en sous-dossier, seulement
  // si la traduction existe (mêmes conditions que dataJS.publie_en/es).
  const langueUrls = { fr: `${SITE_ORIGIN}/glossaire/${slug}/` };
  if (terme.terme_en && terme.definitionFlash_en) langueUrls.en = `${SITE_ORIGIN}/glossaire/${slug}/en/`;
  if (terme.terme_es && terme.definitionFlash_es) langueUrls.es = `${SITE_ORIGIN}/glossaire/${slug}/es/`;
  const { canonicalUrl, hreflangTags, ogLocale, ogLocaleAlternates } = seoHeadTags(langue, langueUrls);

  const titleTag = langue === 'en'
    ? `What is ${nomTerme}? AI Definition | Albexia`
    : langue === 'es'
    ? `¿Qué es ${nomTerme}? Definición IA | Albexia`
    : `C'est quoi ${/^[aeiouhAEIOUH]/.test(nomTerme) ? "l'" : "un "}${nomTerme} ? Définition IA | Albexia`;
  const metaDesc = defFlash.slice(0, 155);

  const outilsSlugs = [...new Set(terme.outils || [])];
  const outilsMatches = outilsSlugs.map(s => tools.find(t => slugify(t.name) === s)).filter(Boolean);
  const outilsHTML = outilsMatches.length
    ? `<div class="niche-section">
  <div class="niche-section-title">${L.outils}</div>
  <div class="niche-tools-grid">
    ${outilsMatches.map(nicheToolCardHTML).join('\n    ')}
  </div>
</div>`
    : '';

  const pourquoiHTML = pourquoiImportant ? `<div class="niche-section">
  <div class="niche-section-title">${L.pourquoi}</div>
  <div class="niche-conseils">${pourquoiImportant}</div>
</div>` : '';

  const enPratiqueHTML = enPratique ? `<div class="niche-section">
  <div class="niche-section-title">${L.enPratique}</div>
  <div class="niche-conseils">${enPratique}</div>
</div>` : '';

  const exempleHTML = exemple ? `<div class="niche-section">
  <div class="niche-section-title">${L.exemple}</div>
  <div class="niche-conseils" style="font-style:italic">${exemple}</div>
</div>` : '';

  const erreurHTML = erreurFrequente ? `<div class="niche-section">
  <div class="glossaire-erreur-box"><strong>${L.erreur}</strong> ${erreurFrequente}</div>
</div>` : '';

  const faqHTML = faqItems.length ? `<div class="niche-section">
  <div class="niche-section-title">${L.faq}</div>
  <div class="niche-faq">
    ${faqItems.map((f, i) => `<div class="niche-faq-item" id="gfaq-${i}">
      <button class="niche-faq-question" onclick="toggleGlossaireFAQ(${i})">
        <span>${f.question}</span>
        <span class="niche-faq-arrow">▼</span>
      </button>
      <div class="niche-faq-answer">${f.reponse}</div>
    </div>`).join('')}
  </div>
</div>` : '';

  const connexesSlugs = [...new Set(terme.termesConnexes || [])];
  const connexesMatches = connexesSlugs
    .map(s => allTermes.find(t => t.slug === s && t.status === 'publie'))
    .filter(Boolean);
  // Les termes connexes renvoient vers leur fiche dans la même langue si
  // elle existe, sinon vers la fiche FR (mieux qu'un lien mort).
  const connexesHTML = connexesMatches.length ? `<div class="niche-section">
  <div class="niche-section-title">${L.connexes}</div>
  <div class="niche-related">
    ${connexesMatches.map(t => {
      const dispo = langue === 'fr' || (langue === 'en' && t.terme_en && t.definitionFlash_en) || (langue === 'es' && t.terme_es && t.definitionFlash_es);
      const href = dispo ? `${R}glossaire/${t.slug}/${langue === 'fr' ? '' : langue + '/'}` : `${R}glossaire/${t.slug}/`;
      return `<a href="${href}" class="niche-related-link">${champTerme(t, 'terme', langue)}</a>`;
    }).join('')}
  </div>
</div>` : '';

  const jsonLdGraph = [
    {
      '@type': 'DefinedTerm',
      name: nomTerme,
      description: defFlash,
      inDefinedTermSet: { '@type': 'DefinedTermSet', name: 'Glossaire IA Albexia', url: `${SITE_ORIGIN}/glossaire/` },
      url: canonicalUrl,
    },
  ];
  if (faqItems.length) {
    jsonLdGraph.push({
      '@type': 'FAQPage',
      mainEntity: faqItems.map(f => ({
        '@type': 'Question',
        name: f.question,
        acceptedAnswer: { '@type': 'Answer', text: (f.reponse || '').replace(/<[^>]+>/g, '') },
      })),
    });
  }
  const jsonLdHTML = `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@graph': jsonLdGraph })}</script>`;

  return `<!DOCTYPE html>
<html lang="${langue}">
<head>
  <meta charset="UTF-8" />
  <script src="${R}js/theme.js"></script>
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${titleTag}</title>
  <meta name="description" content="${metaDesc}" />
  <meta name="robots" content="index, follow" />
  <link rel="canonical" href="${canonicalUrl}" />
${hreflangTags}
  <meta property="og:title" content="${nomTerme} — ${L.ogSuffix}" />
  <meta property="og:description" content="${metaDesc}" />
  <meta property="og:type" content="article" />
  <meta property="og:url" content="${canonicalUrl}" />
  <meta property="og:locale" content="${ogLocale}" />
${ogLocaleAlternates}
  ${jsonLdHTML}
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500;9..144,600;9..144,700&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="${R}css/style.css" />
  <link rel="stylesheet" href="${R}css/niche.css" />
  <style>
    .glossaire-niveau-badge{display:inline-flex; align-items:center; gap:4px; font-size:11px; font-weight:600; padding:3px 10px; border-radius:var(--radius); border:1px solid; margin-bottom:16px;}
    .glossaire-erreur-box{background:var(--bg2); border:1px solid var(--border); border-radius:var(--radius); padding:16px 20px; font-size:14px; line-height:1.7; color:var(--text);}
    .glossaire-erreur-box strong{color:var(--accent);}
  </style>
  <link rel="stylesheet" href="${R}css/themes.css">
</head>
<body>

${navHTML(langue)}

<section class="niche-hero">
  <div class="niche-hero-glow"></div>
  ${glossaireNiveauBadgeHTML(terme.niveau)}
  <h1>${nomTerme}</h1>
  <p style="font-size:17px">${defFlash}</p>
</section>

${pourquoiHTML}
${exempleHTML}
${enPratiqueHTML}
${erreurHTML}
${faqHTML}
${outilsHTML}
${connexesHTML}

<a href="${R}glossaire/${langue === 'fr' ? '' : langue + '/'}" class="niche-back">${L.retour}</a>

${footerHTML(langue)}
${faqHTML ? '<script>function toggleGlossaireFAQ(i){document.getElementById("gfaq-"+i).classList.toggle("open");}</script>' : ''}
<script src="${R}js/tool-likes.js"></script>
${sharedJS()}
</body>
</html>`;
}

// ════════════════════════════════════════════════════════════
// VIDÉOTHÈQUE (tutoriels vidéo par outil)
// ════════════════════════════════════════════════════════════
// Reproduit EXACTEMENT la structure et le CSS de tutoriels.html /
// tutoriel-outil.html (déjà présents dans style.css : .tuto-*, .outil-*,
// .filtre-*, .duree-*, .faq-*, .btn-save-video...). Seule différence :
// les données viennent de Firestore (`outils/{id}.videotheque[]`) et
// sont injectées au moment de la génération plutôt que fetchées en
// runtime depuis tutoriels.json. js/tutoriels.js et js/tutoriel-outil.js
// ne gèrent donc plus que l'interaction (accordéon, filtres, modals),
// plus aucune logique de fetch/render — ils sont 100% génériques et
// partagés par toutes les pages générées.

// ── Textes statiques des pages d'outil (/tools/.../tutoriels/) : 3 langues figées dans le HTML ──
const TUTO_OUTIL_I18N = {
  fr: {
    home: 'Accueil', tools: 'Outils', blog: 'Blog', tutorials: 'Tutoriels', legal: 'Mentions légales', privacy: 'Confidentialité',
    copyright: "© 2025-2026 Albexia · L'annuaire IA francophone de référence",
    back: 'Voir la fiche complète de {tool}',
    h1: 'Maîtrisez {tool} : La vidéothèque complète',
    title: 'Maîtrisez {tool} : La vidéothèque complète | Albexia',
    metaPrefix: '{n} tutoriels vidéo gratuits en français pour apprendre {tool}.',
    meta: 'Tous les tutoriels vidéo pour apprendre et maîtriser {tool}. {n} vidéos sélectionnées, filtrables par durée. Gratuit, en français.',
    ld: 'Tutoriels vidéo {tool}',
    duration: 'Durée', all: 'Tout', lt10: '< 10 min', r1020: '10 – 20 min', r2030: '20 – 30 min', r3045: '30 – 45 min', r4560: '45 min – 1h', gt1h: '1h+',
    resOne: '{n} résultat', resMany: '{n} résultats',
    submitVideo: 'Soumettre une vidéo',
    save: 'Sauvegarder cette vidéo', unsave: 'Retirer des vidéos sauvegardées',
    playerAria: 'Lecteur vidéo', closePlayer: 'Fermer le lecteur', iframeTitle: 'Tutoriel vidéo', close: 'Fermer',
    mAria: 'Soumettre un tutoriel', mTitle: 'Soumettre un tutoriel', mThisTool: 'cet outil',
    mSub1: 'Proposez une vidéo pour ', mSub2: ". Notre équipe éditoriale l'examinera sous 48h.",
    mUrl: 'URL de la vidéo YouTube *', mTool: 'Outil concerné', mSelect: 'Sélectionner un outil…', mOther: 'Autre outil IA',
    mName: 'Votre nom ou pseudo (optionnel)', mNamePh: 'Jean-Michel ou @MonCanal', mEmail: 'Votre email (pour notification)', mEmailPh: 'vous@exemple.com',
    mSubmit: 'Soumettre la vidéo →', mNote: "Soumission gratuite · Réponse sous 48h · Droit d'auteur respecté",
  },
  en: {
    home: 'Home', tools: 'Tools', blog: 'Blog', tutorials: 'Tutorials', legal: 'Legal notice', privacy: 'Privacy',
    copyright: '© 2025-2026 Albexia · The reference francophone AI directory',
    back: 'View the full {tool} page',
    h1: 'Master {tool}: the complete video library',
    title: 'Master {tool}: the complete video library | Albexia',
    metaPrefix: '{n} free video tutorials in English to learn {tool}.',
    meta: 'All the video tutorials to learn and master {tool}. {n} selected videos, filterable by duration. Free.',
    ld: '{tool} video tutorials',
    duration: 'Duration', all: 'All', lt10: '< 10 min', r1020: '10 – 20 min', r2030: '20 – 30 min', r3045: '30 – 45 min', r4560: '45 min – 1 h', gt1h: '1 h+',
    resOne: '{n} result', resMany: '{n} results',
    submitVideo: 'Submit a video',
    save: 'Save this video', unsave: 'Remove from saved videos',
    playerAria: 'Video player', closePlayer: 'Close player', iframeTitle: 'Video tutorial', close: 'Close',
    mAria: 'Submit a tutorial', mTitle: 'Submit a tutorial', mThisTool: 'this tool',
    mSub1: 'Suggest a video for ', mSub2: '. Our editorial team will review it within 48 hours.',
    mUrl: 'YouTube video URL *', mTool: 'Related tool', mSelect: 'Select a tool…', mOther: 'Other AI tool',
    mName: 'Your name or handle (optional)', mNamePh: 'John or @MyChannel', mEmail: 'Your email (for notification)', mEmailPh: 'you@example.com',
    mSubmit: 'Submit the video →', mNote: 'Free submission · Reply within 48h · Copyright respected',
  },
  es: {
    home: 'Inicio', tools: 'Herramientas', blog: 'Blog', tutorials: 'Tutoriales', legal: 'Aviso legal', privacy: 'Privacidad',
    copyright: '© 2025-2026 Albexia · El directorio de IA francófono de referencia',
    back: 'Ver la ficha completa de {tool}',
    h1: 'Domina {tool}: la videoteca completa',
    title: 'Domina {tool}: la videoteca completa | Albexia',
    metaPrefix: '{n} tutoriales en vídeo gratuitos en español para aprender {tool}.',
    meta: 'Todos los tutoriales en vídeo para aprender y dominar {tool}. {n} vídeos seleccionados, filtrables por duración. Gratis.',
    ld: 'Tutoriales en vídeo de {tool}',
    duration: 'Duración', all: 'Todo', lt10: '< 10 min', r1020: '10 – 20 min', r2030: '20 – 30 min', r3045: '30 – 45 min', r4560: '45 min – 1 h', gt1h: '1 h+',
    resOne: '{n} resultado', resMany: '{n} resultados',
    submitVideo: 'Enviar un vídeo',
    save: 'Guardar este vídeo', unsave: 'Quitar de los vídeos guardados',
    playerAria: 'Reproductor de vídeo', closePlayer: 'Cerrar el reproductor', iframeTitle: 'Tutorial en vídeo', close: 'Cerrar',
    mAria: 'Enviar un tutorial', mTitle: 'Enviar un tutorial', mThisTool: 'esta herramienta',
    mSub1: 'Propón un vídeo para ', mSub2: '. Nuestro equipo editorial lo revisará en 48 h.',
    mUrl: 'URL del vídeo de YouTube *', mTool: 'Herramienta relacionada', mSelect: 'Seleccionar una herramienta…', mOther: 'Otra herramienta de IA',
    mName: 'Tu nombre o alias (opcional)', mNamePh: 'Juan o @MiCanal', mEmail: 'Tu correo (para notificarte)', mEmailPh: 'tu@ejemplo.com',
    mSubmit: 'Enviar el vídeo →', mNote: 'Envío gratuito · Respuesta en 48 h · Derechos de autor respetados',
  },
};
const tutoL = (langue) => TUTO_OUTIL_I18N[langue] || TUTO_OUTIL_I18N.fr;

const VIDEOTHEQUE_FAQ = [
  { q: "Est-il légal de visionner ces vidéos sur votre site ?", a: "Oui, absolument. Nous utilisons le lecteur officiel de YouTube, en respectant les conditions d'utilisation de la plateforme. L'auteur original conserve tous ses droits, sa publicité et ses vues. Chaque visionnage depuis Albexia est comptabilisé dans les statistiques du créateur." },
  { q: "Comment sont sélectionnées les vidéos pour chaque outil ?", a: "Notre équipe éditoriale analyse chaque soumission. Nous vérifions la qualité du son, de l'image, mais surtout la pertinence pédagogique. Une vidéo doit apporter une réelle valeur ajoutée (tutoriel, cas pratique, comparatif) pour être validée et apparaître dans notre annuaire." },
  { q: "Pourquoi filtrer par durée ?", a: "Tout le monde n'a pas le même besoin ni le même temps disponible. Si vous voulez juste un aperçu, une vidéo de 5 minutes suffit. Si vous souhaitez configurer l'outil pour votre entreprise, vous aurez besoin d'une formation de 30 à 40 minutes. Le filtre vous permet de trouver exactement le contenu adapté à votre situation." },
  { q: "Je suis YouTubeur, pourquoi soumettre ma vidéo ?", a: "Soumettre votre vidéo vous permet d'apparaître devant une audience ultra-ciblée. Un utilisateur qui consulte la fiche d'une IA est déjà convaincu d'utiliser cet outil — c'est l'endroit idéal pour gagner des abonnés qualifiés et renforcer votre autorité dans le domaine de l'IA francophone." },
  { q: "Que se passe-t-il si un outil change d'interface ?", a: "C'est l'avantage de notre système communautaire. Si une vidéo devient obsolète suite à une mise à jour, la communauté peut en signaler de plus récentes. Nous actualisons régulièrement les tutoriels pour qu'ils correspondent aux versions actuelles des logiciels." },
  { q: "Est-ce gratuit d'utiliser l'annuaire et de regarder les vidéos ?", a: "Oui, l'accès à notre plateforme et le visionnage des vidéos sont entièrement gratuits. Nous nous finançons par des partenariats affiliés avec les outils référencés pour garantir que l'apprentissage de l'IA reste accessible à tous, en particulier dans les pays francophones." },
];

const VIDEOTHEQUE_EDITORIAL = `
<h3>La vidéo : le support ultime de l'apprentissage technologique</h3>
<p>Pourquoi avoir choisi de placer la vidéo au cœur de notre annuaire ? Parce que dans le domaine de l'IA, une image vaut réellement mille mots. Lire une documentation technique sur un nouveau modèle de génération d'images comme Midjourney ou un outil d'automatisation comme Make peut s'avérer fastidieux. À l'inverse, regarder un expert manipuler l'interface, ajuster ses prompts et montrer les erreurs à éviter offre une courbe d'apprentissage fulgurante.</p>
<p>La vidéo permet de capturer la subtilité du « flux de travail » (workflow). Elle montre le temps de rendu réel, la réactivité de l'interface et, surtout, le résultat concret. En intégrant des tutoriels YouTube directement sous nos fiches outils, nous créons un écosystème d'apprentissage immédiat.</p>
<h3>Une diversité de formats pour tous les besoins</h3>
<p>Nous avons structuré notre vidéothèque pour répondre à la diversité des usages modernes. Nos filtres de durée vous permettent d'accéder à de véritables formations gratuites : une vidéo de 40 ou 50 minutes n'est pas qu'une simple démo, c'est un cours magistral où le créateur prend le temps de creuser les paramètres avancés. En filtrant les vidéos par durée, nous vous redonnons le contrôle sur votre temps de formation.</p>
<h3>Le soutien aux créateurs : une relation gagnant-gagnant</h3>
<p>Notre plateforme repose sur un principe éthique fondamental : le respect du droit d'auteur et le soutien aux créateurs de contenu. En utilisant l'intégration officielle via le lecteur YouTube, nous garantissons que chaque vue générée sur notre annuaire compte pour le créateur original. Nous encourageons les auteurs de vidéos à soumettre eux-mêmes leurs contenus pour renforcer leur autorité auprès d'un public qualifié.</p>`;

// "12:34" ou "1:08:30" → secondes (pour le filtre durée côté client)
function dureeVersSecondes(duree) {
  if (!duree) return 0;
  const parts = String(duree).split(':').map(n => parseInt(n, 10) || 0);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

function toolVideothequeFolder(tool) {
  const plan   = tool.plan === 'featured' ? 'featured' : tool.plan === 'starter' ? 'starter' : 'standard';
  const langue = tool.langue || 'fr';
  const slug   = slugify(tool.name);
  if (!slug) return null;
  return { plan, langue, slug, folder: path.join('tools', plan, langue, slug, 'tutoriels') };
}

// ── Nav classique (identique à tutoriels.html/tutoriel-outil.html, PAS la navHTML() du reste du site) ──
// Adaptation : les hrefs Blog/Galerie pointent vers les ancres actuelles de
// index.html (blog.html/galerie.html n'existent plus en fichiers séparés
// aujourd'hui) ; tout le reste (markup, classes) est repris à l'identique.
function tutoNavHTML(outilId, outilNom) {
  const onclickSoumettre = `ouvrirModalSoumission('${outilId||''}','${(outilNom||'').replace(/'/g,"&#39;")}')`;
  return `<nav>
  <a href="${R}" class="logo" style="text-decoration:none;color:inherit;">
    <svg viewBox="0 0 130 36" xmlns="http://www.w3.org/2000/svg" height="32" aria-label="Albexia">
      <polygon points="2,10 14,32 10,32" fill="#ff6b9d"/>
      <polygon points="14,2 18,12 10,12" fill="#ff6b9d" opacity="0.6"/>
      <polygon points="26,10 14,32 18,32" fill="#ff6b9d"/>
      <text x="36" y="26" font-family="Georgia,serif" font-size="20" font-weight="700" fill="#f0f0f5" letter-spacing="-0.5">Albe<tspan fill="#ff6b9d">x</tspan>ia</text>
    </svg>
  </a>
  <div class="nav-links">
    <a href="${R}#tools" class="nav-link" style="text-decoration:none;">Outils</a>
    <a href="${R}#blog" class="nav-link" style="text-decoration:none;">Blog</a>
    <a href="${R}#gallery" class="nav-link" style="text-decoration:none;">Galerie</a>
    <a href="${R}tutoriels/" class="nav-link active" style="text-decoration:none;">Tutoriels</a>
    <a href="${R}ressources.html" class="nav-link" style="text-decoration:none;">Ressources</a>
  </div>
  <button class="nav-cta" onclick="${onclickSoumettre}">↑ Soumettre un tutoriel</button>
</nav>`;
}

// ── Nav minimale de la page hub /tutoriels/ : Albexia | Accueil | Outils | Blog ──
function tutoHubNavHTML(langue) {
  const st = !!langue;              // page d'outil : texte figé dans la langue ; hub : i18n runtime
  const L = tutoL(langue);
  const lien = (k, href) => `<a href="${href}" class="nav-link"${st ? '' : ` data-i18n="nav.${k}"`} style="text-decoration:none;">${L[k]}</a>`;
  return `<nav>
  <a href="${R}" class="logo" style="text-decoration:none;color:inherit;">
    <svg viewBox="0 0 130 36" xmlns="http://www.w3.org/2000/svg" height="32" aria-label="Albexia">
      <polygon points="2,10 14,32 10,32" fill="#ff6b9d"/>
      <polygon points="14,2 18,12 10,12" fill="#ff6b9d" opacity="0.6"/>
      <polygon points="26,10 14,32 18,32" fill="#ff6b9d"/>
      <text x="36" y="26" font-family="Georgia,serif" font-size="20" font-weight="700" fill="#f0f0f5" letter-spacing="-0.5">Albe<tspan fill="#ff6b9d">x</tspan>ia</text>
    </svg>
  </a>
  <div class="nav-links">
    ${lien('home', R + '')}
    ${lien('tools', R + '#tools')}
    ${lien('blog', R + '#blog')}
  </div>
</nav>`;
}

// ── Footer propre à ces deux pages (identique à l'original, pas footerHTML() du reste du site) ──
function tutoFooterHTML(langue) {
  const L = tutoL(langue);
  return `<footer style="border-top:1px solid var(--border);padding:32px;text-align:center;color:var(--text-dim);font-size:12px;margin-top:auto;">
  <p style="margin-bottom:8px;">
    <a href="${R}#tools" style="color:var(--text-dim);text-decoration:none;margin:0 10px;">${L.tools}</a>
    <a href="${R}#blog" style="color:var(--text-dim);text-decoration:none;margin:0 10px;">${L.blog}</a>
    <a href="${R}tutoriels/" style="color:var(--accent2);text-decoration:none;margin:0 10px;">${L.tutorials}</a>
    <a href="${R}mentions-legales.html" style="color:var(--text-dim);text-decoration:none;margin:0 10px;">${L.legal}</a>
    <a href="${R}politique-confidentialite.html" style="color:var(--text-dim);text-decoration:none;margin:0 10px;">${L.privacy}</a>
  </p>
  <p>${L.copyright}</p>
</footer>`;
}

// ── Modal lecteur YouTube plein écran (identique à l'original) ──
function tutoPlayerModalHTML(langue) {
  const L = tutoL(langue);
  return `<div id="tuto-player-modal" class="tuto-player-modal" role="dialog" aria-modal="true" aria-label="${L.playerAria}">
  <div class="tuto-player-inner">
    <div class="tuto-player-top">
      <p id="tuto-player-titre" class="tuto-player-titre"></p>
      <button class="tuto-player-close" onclick="fermerPlayer()" aria-label="${L.closePlayer}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
      </button>
    </div>
    <div class="tuto-player-frame">
      <iframe id="tuto-player-iframe" src="" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen title="${L.iframeTitle}"></iframe>
    </div>
  </div>
</div>`;
}

// ── Modal soumission d'une vidéo (identique à l'original, select peuplé au build) ──
function tutoSoumissionModalHTML(toolsAvecVideo, langue) {
  const L = tutoL(langue);
  const options = toolsAvecVideo.map(t =>
    `<option value="${String(t.id||slugify(t.name))}">${t.name}</option>`
  ).join('\n          ');
  return `<div id="tuto-modal-soumission" class="tuto-modal-soumission" role="dialog" aria-modal="true" aria-label="${L.mAria}">
  <div class="tuto-modal-inner">
    <button class="tuto-modal-close" id="soumission-fermer" aria-label="${L.close}">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
    </button>
    <div class="tuto-modal-ico">🎬</div>
    <h2 class="tuto-modal-titre">${L.mTitle}</h2>
    <p class="tuto-modal-sub">${L.mSub1}<strong id="soumission-outil-nom">${L.mThisTool}</strong>${L.mSub2}</p>
    <form id="form-soumission" novalidate>
      <input type="hidden" id="soumission-outil-id" name="outil_id" value="">
      <div class="tuto-form-field">
        <label class="tuto-form-label" for="s-url">${L.mUrl}</label>
        <input class="tuto-form-input" type="url" id="s-url" name="url" placeholder="https://www.youtube.com/watch?v=..." required>
      </div>
      <div class="tuto-form-field">
        <label class="tuto-form-label" for="s-outil">${L.mTool}</label>
        <select class="tuto-form-select" id="s-outil" name="outil">
          <option value="">${L.mSelect}</option>
          ${options}
          <option value="autre">${L.mOther}</option>
        </select>
      </div>
      <div class="tuto-form-field">
        <label class="tuto-form-label" for="s-nom">${L.mName}</label>
        <input class="tuto-form-input" type="text" id="s-nom" name="nom" placeholder="${L.mNamePh}">
      </div>
      <div class="tuto-form-field">
        <label class="tuto-form-label" for="s-email">${L.mEmail}</label>
        <input class="tuto-form-input" type="email" id="s-email" name="email" placeholder="${L.mEmailPh}">
      </div>
      <button type="submit" class="tuto-form-submit" id="soumission-submit">${L.mSubmit}</button>
      <p class="tuto-form-note">${L.mNote}</p>
    </form>
  </div>
</div>`;
}

// ── FAQ (classes .faq-item/.faq-question/.faq-icone/.faq-reponse — identique à renderFAQ()) ──
function tutoFaqHTML() {
  const items = VIDEOTHEQUE_FAQ.map((f, i) => `<div class="faq-item" id="faq-${i}">
      <button class="faq-question" onclick="toggleFAQ(${i})" aria-expanded="false">
        <span data-i18n="tuto.faq.q${i+1}">${f.q}</span>
        <svg class="faq-icone" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
      </button>
      <div class="faq-reponse" id="faq-rep-${i}">
        <p data-i18n="tuto.faq.a${i+1}">${f.a}</p>
      </div>
    </div>`).join('\n');
  return `<section class="tuto-faq-wrap">
  <div class="tuto-faq-head"><h2 data-i18n="tuto.faqTitle">Questions fréquentes</h2></div>
  <div class="faq-list" id="tuto-faq-list">${items}</div>
</section>`;
}

function tutoEditorialHTML() {
  // Chaque <h3>/<p> reçoit une clé i18n (tuto.ed.1 … tuto.ed.7) dans l'ordre du texte FR
  let n = 0;
  const body = VIDEOTHEQUE_EDITORIAL.replace(/<(h3|p)>/g, (m, tag) => `<${tag} data-i18n="tuto.ed.${++n}">`);
  return `<section class="tuto-editorial-wrap">
  <div class="tuto-editorial-head">
    <h2 data-i18n="tuto.ed.title">Pourquoi la vidéo est-elle le meilleur moyen de maîtriser l'IA&nbsp;?</h2>
  </div>
  <div class="tuto-editorial-body">${body}</div>
</section>`;
}

// ── Miniature vidéo dans l'aperçu accordéon d'une carte (page vitrine) — identique à miniatureHTML() ──
function miniatureHTML(v, tool) {
  const outilId = String(tool.id || slugify(tool.name));
  const videoData = JSON.stringify({
    videoId: v.youtube_id, outilId, outilNom: tool.name,
    outilPage: `${R}${toolVideothequeFolder(tool).folder}/`.replace(/\\/g,'/'),
    titre: v.titre, canal: v.canal||'', duree: v.duree||'', youtubeId: v.youtube_id,
  }).replace(/"/g, '&quot;');
  const titreEsc = v.titre.replace(/'/g, "&#39;");
  return `<div class="tuto-thumb" title="${v.titre}">
    <div class="tuto-thumb-img" onclick="ouvrirPlayer('${v.youtube_id}','${titreEsc}')">
      <img src="https://img.youtube.com/vi/${v.youtube_id}/mqdefault.jpg" alt="${v.titre}" loading="lazy" onerror="this.src='${R}assets/placeholder-video.svg'">
      <div class="thumb-play"><svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg></div>
      <span class="thumb-badge badge-video">▶ Vidéo</span>
      <span class="thumb-duree">${v.duree||''}</span>
    </div>
    <div class="tuto-thumb-footer">
      <div onclick="ouvrirPlayer('${v.youtube_id}','${titreEsc}')">
        <p class="thumb-titre">${v.titre}</p>
        <p class="thumb-canal">${v.canal||''}</p>
      </div>
      <button class="btn-save-video" data-video-id="${v.youtube_id}" title="Sauvegarder cette vidéo" aria-label="Sauvegarder cette vidéo"
        onclick="event.stopPropagation(); window._toggleSaveVideo(this, JSON.parse(this.dataset.videoData));"
        data-video-data="${videoData}">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>
      </button>
    </div>
  </div>`;
}

// ── Carte outil (page vitrine) — identique à carteHTML() de l'ancien tutoriels.js ──
// Compromis assumé : le doc Firestore `outils` n'a pas de champ `couleur` par
// outil (existait dans tutoriels.json). Le logo utilise donc un fond neutre
// + l'emoji de l'outil au lieu de la couleur de marque individuelle.
// ── Les 3 versions (fr/en/es) d'une vidéothèque : nom/description/tags de la traduction liée si elle existe ──
const VT_LANGS = ['fr', 'en', 'es'];
function vtViewsFor(tool, allTools) {
  const ownLang = tool.langue || 'fr';
  const views = {};
  for (const lang of VT_LANGS) {
    if (lang === ownLang) { views[lang] = { view: tool, fiche: tool }; continue; }
    const relId = (tool.traductions || {})[lang];
    const rel = relId ? (allTools || []).find(t => String(t.id) === String(relId)) : null;
    const base = rel && rel.name ? rel : null;
    views[lang] = {
      view: { ...tool, langue: lang, plan: base ? base.plan : tool.plan,
              name: base?.name || tool.name, description: base?.description || tool.description,
              category: base?.category || tool.category, tags: (base?.tags && base.tags.length) ? base.tags : tool.tags },
      fiche: base || tool,
    };
  }
  return views;
}

function tutoCardHTML(tool, allTools, tousOutils) {
  const info = toolVideothequeFolder(tool);
  if (!info) return '';
  const videos = tool.videotheque || [];
  const pageUrl = `${R}tools/${info.plan}/${info.langue}/${info.slug}/tutoriels/`;
  // Lien « Voir tous… » par langue : le hub change de langue en direct (i18n), le lien suit
  const vues = vtViewsFor(tool, tousOutils || []);
  const hrefLang = {};
  for (const l of VT_LANGS) { const i = toolVideothequeFolder(vues[l].view); hrefLang[l] = i ? `${R}${i.folder.replace(/\\/g, '/')}/` : pageUrl; }
  const apercu = videos.slice(0, 5).map(v => miniatureHTML(v, tool)).join('');
  const tags = (tool.tags||[]).map(t => `<span class="tuto-tag">${t}</span>`).join('');
  const attrVars = o => JSON.stringify(o).replace(/&/g,'&amp;').replace(/"/g,'&quot;');
  const nomVars = attrVars({ tool: tool.name });
  // Description / catégorie dans chaque langue (document traduit lié, sinon repli FR)
  const attrEsc = (x) => String(x == null ? '' : x).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const txtAttrs = (champ) => VT_LANGS.map(l => { const v = vues[l].view[champ] || tool[champ] || ''; return `data-txt-${l}="${attrEsc(champ === 'category' ? categoryName(v, l) : v)}"`; }).join(' ');
  const nbKey = videos.length > 1 ? 'tuto.videoMany' : 'tuto.videoOne';
  const nbTxt = `${videos.length} vidéo${videos.length>1?'s':''}`;

  return `<article class="tuto-card" id="carte-${info.slug}" data-id="${info.slug}" data-cat="${slugify(tool.category||'')}" data-nom="${attrEsc(((tool.name||'')+' '+(tool.tags||[]).join(' ')).toLowerCase())}">
    <div class="tuto-card-header">
      <div class="tuto-card-identity">
        <div class="tuto-card-logo" style="background:var(--bg3);color:var(--text);overflow:hidden;padding:0;">
          <img src="${tool.favicon || ''}" alt="${tool.name}" width="24" height="24" loading="lazy" style="display:block;" onerror="this.replaceWith(Object.assign(document.createElement('span'),{textContent:'${tool.emoji||'🤖'}'}))">
        </div>
        <div>
          <h3 class="tuto-card-nom">${tool.name}</h3>
          <span class="tuto-card-cat" ${txtAttrs('category')}>${tool.category||''}</span>
        </div>
      </div>
      <div class="tuto-card-meta">
        <div class="tuto-card-note" id="note-${info.slug}"></div>
        <span class="tuto-card-avis" id="avis-${info.slug}"></span>
        <span class="tuto-card-badge-count" data-i18n="${nbKey}" data-vars="${attrVars({ n: videos.length })}">${nbTxt}</span>
      </div>
    </div>

    <p class="tuto-card-desc-courte" ${txtAttrs('description')}>${tool.description||''}</p>

    <div class="tuto-card-tags">${tags}</div>

    <div class="tuto-card-actions">
      <button class="tuto-card-btn tuto-btn-voir" data-id="${info.slug}" onclick="toggleCarte('${info.slug}')">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
        <span data-i18n="tuto.seeTutorials">Voir les tutoriels</span>
      </button>
    </div>

    <div class="tuto-card-expand" id="expand-${info.slug}">
      <div class="tuto-expand-inner">
        <div class="tuto-section-label">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>
          <span data-i18n="tuto.sectionLabel" data-vars="${nomVars}">Tutoriels vidéo pour comprendre et utiliser ${tool.name}</span>
        </div>
        <div class="tuto-video-grid">${apercu}</div>
        <a href="${pageUrl}" class="tuto-voir-tout" data-href-fr="${hrefLang.fr}" data-href-en="${hrefLang.en}" data-href-es="${hrefLang.es}">
          <span data-i18n="tuto.seeAll" data-vars="${nomVars}">Voir tous les tutoriels pour ${tool.name}</span>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
        </a>
      </div>
    </div>
  </article>`;
}

// ── Lien « tutoriels de l'outil » par langue + textes traduits (hub vidéothèque) ──
function vtLienOutil(tool, tousOutils) {
  const info = toolVideothequeFolder(tool);
  const pageUrl = `${R}tools/${info.plan}/${info.langue}/${info.slug}/tutoriels/`;
  const vues = vtViewsFor(tool, tousOutils || []);
  const h = {};
  for (const l of VT_LANGS) { const i = toolVideothequeFolder(vues[l].view); h[l] = i ? `${R}${i.folder.replace(/\\/g, '/')}/` : pageUrl; }
  const attrs = `href="${pageUrl}" ` + VT_LANGS.map(l => `data-href-${l}="${h[l]}"`).join(' ');
  return { info, vues, attrs, pageUrl };
}
function vtAttrEsc(x) { return String(x == null ? '' : x).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }
function vtTxtAttrs(tool, vues, champ) {
  return VT_LANGS.map(l => { const v = vues[l].view[champ] || tool[champ] || ''; return `data-txt-${l}="${vtAttrEsc(champ === 'category' ? categoryName(v, l) : v)}"`; }).join(' ');
}

// ── Carte du catalogue (hub /tutoriels/) : sobre, une par outil ──
function tutoCatalogCardHTML(tool, tousOutils, idx) {
  const lien = vtLienOutil(tool, tousOutils);
  const { info, vues } = lien;
  const videos = tool.videotheque || [];
  const domaine = (tool.url || '').replace(/^https?:\/\//, '').split('/')[0];
  const lettre = ((tool.name || '?').match(/[A-Za-z0-9]/) || ['?'])[0].toUpperCase();
  const nbKey = videos.length > 1 ? 'tuto.videoMany' : 'tuto.videoOne';
  const nbTxt = `${videos.length} vidéo${videos.length > 1 ? 's' : ''}`;
  const recherche = [tool.name, tool.category, tool.description, ...(tool.tags || [])].join(' ').toLowerCase();
  return `<article class="th-card" id="carte-${info.slug}" data-id="${info.slug}" data-i="${idx}" data-cat="${slugify(tool.category || '')}" data-nom="${vtAttrEsc(recherche)}">
    <div class="th-card-top">
      <span class="th-logo">${domaine ? `<img src="${tool.favicon || ''}" alt="" width="22" height="22" loading="lazy" onerror="this.replaceWith(document.createTextNode('${lettre}'))">` : lettre}</span>
      <h3 class="th-card-name">${tool.name}</h3>
      <span class="th-chip" ${vtTxtAttrs(tool, vues, 'category')}>${tool.category || ''}</span>
    </div>
    <p class="th-card-desc" ${vtTxtAttrs(tool, vues, 'description')}>${tool.description || ''}</p>
    <div class="th-card-foot">
      <span class="th-count" data-i18n="${nbKey}" data-vars="${vtAttrEsc(JSON.stringify({ n: videos.length }))}">${nbTxt}</span>
      <span class="tuto-card-note" id="note-${info.slug}"></span><span class="tuto-card-avis" id="avis-${info.slug}"></span>
      <a class="th-see" ${lien.attrs}><span data-i18n="tuto.see">Voir</span><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M9 5l7 7-7 7"/></svg></a>
    </div>
  </article>`;
}

// ── Carte vidéo (grille complète, page par outil) — identique à carteVideoHTML() ──
function carteVideoHTML(v, tool, langue) {
  const L = tutoL(langue);
  const outilId = String(tool.id || slugify(tool.name));
  const secondes = dureeVersSecondes(v.duree);
  const titreEsc = v.titre.replace(/'/g, "&#39;");
  const videoData = JSON.stringify({
    videoId: v.youtube_id, outilId, outilNom: tool.name,
    outilPage: `${R}${toolVideothequeFolder(tool).folder}/`.replace(/\\/g,'/'),
    titre: v.titre, canal: v.canal||'', duree: v.duree||'', youtubeId: v.youtube_id,
  }).replace(/"/g, '&quot;');
  return `<div class="outil-video-card" title="${v.titre}" data-secondes="${secondes}">
    <div class="outil-video-thumb" onclick="ouvrirPlayer('${v.youtube_id}','${titreEsc}')">
      <img src="https://img.youtube.com/vi/${v.youtube_id}/mqdefault.jpg" alt="${v.titre}" loading="lazy" onerror="this.src='${R}assets/placeholder-video.svg'">
      <div class="outil-thumb-overlay">
        <div class="outil-play-btn"><svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg></div>
      </div>
      <span class="thumb-duree">${v.duree||''}</span>
    </div>
    <div class="outil-video-info">
      <p class="outil-video-titre" onclick="ouvrirPlayer('${v.youtube_id}','${titreEsc}')">${v.titre}</p>
      <div class="outil-video-footer">
        <p class="outil-video-canal">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
          ${v.canal||''}
        </p>
        <button class="btn-save-video" data-video-id="${v.youtube_id}" title="${L.save}" aria-label="${L.save}"
          onclick="event.stopPropagation(); window._toggleSaveVideo(this, JSON.parse(this.dataset.videoData));"
          data-video-data="${videoData}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>
        </button>
      </div>
    </div>
  </div>`;
}

// ── Module Firestore inline (note réelle + save vidéo) — identique à l'original, juste des chemins absolus ──
function tutoFirestoreModuleHTML(mode, langue) {
  const SAVEL = tutoL(langue);
  const noteFn = mode === 'hub' ? `
  /* Charger la note réelle pour un outil — appelée pour chaque carte de la vitrine */
  window._chargerNoteOutil = async function(outilId, noteEl, avisEl) {
    try {
      const { ratingAverage, ratingCount } = await getRatingSummary(outilId);
      if (!ratingCount) { if (noteEl) noteEl.style.display='none'; if (avisEl) avisEl.style.display='none'; return; }
      const plein = Math.floor(ratingAverage), demi = (ratingAverage % 1) >= 0.5 ? 1 : 0, vide = 5 - plein - demi;
      const etoiles = '★'.repeat(plein) + (demi?'½':'') + '☆'.repeat(vide);
      if (noteEl) noteEl.innerHTML = \`\${etoiles} <span>\${ratingAverage}</span>\`;
      if (avisEl) { avisEl.setAttribute('data-i18n','tuto.reviewsN'); avisEl.setAttribute('data-vars', JSON.stringify({n: ratingCount})); window.tutoApplyVars && window.tutoApplyVars(); }
    } catch { if (noteEl) noteEl.style.display='none'; if (avisEl) avisEl.style.display='none'; }
  };
  document.querySelectorAll('[id^="carte-"]').forEach(carte => {
    const slug = carte.id.replace('carte-','');
    window._chargerNoteOutil(slug, document.getElementById('note-'+slug), document.getElementById('avis-'+slug));
  });` : `
  /* Note réelle pour la page d'un seul outil */
  window._chargerNoteReelle = async function(toolSlug) {
    const noteEl = document.getElementById('outil-note');
    try {
      const { ratingAverage, ratingCount } = await getRatingSummary(toolSlug);
      if (!noteEl) return;
      if (!ratingCount) { noteEl.innerHTML = ''; return; }
      const plein = Math.floor(ratingAverage), demi = (ratingAverage % 1) >= 0.5 ? 1 : 0, vide = 5 - plein - demi;
      const etoiles = '★'.repeat(plein) + (demi?'½':'') + '☆'.repeat(vide);
      noteEl.innerHTML = \`\${etoiles} <strong>\${ratingAverage}</strong> <span>(\${ratingCount} avis)</span>\`;
    } catch { if (noteEl) noteEl.innerHTML = ''; }
  };
  window._chargerNoteReelle('__OUTIL_ID__');`;

  return `<script type="module">
  import { getRatingSummary } from '${R}js/reviews.js';
  import { auth } from '${R}js/firebase-config.js';
  import { saveVideo, unsaveVideo, getSavedVideos } from '${R}js/firestore.js';
  import { onAuthStateChanged } from '${R}js/firebase-config.js';

  let _currentUser = null;
  let _savedVideoIds = new Set();

  onAuthStateChanged(auth, async (user) => {
    _currentUser = user;
    if (user) {
      const saved = await getSavedVideos(user.uid);
      _savedVideoIds = new Set(saved.map(v => v.videoId));
    } else { _savedVideoIds = new Set(); }
    window._refreshSaveBtns?.(); window._refreshSaveBtnsTuto?.();
  });
${noteFn}

  window._toggleSaveVideo = async function(btn, videoData) {
    if (!_currentUser) { window.location.href = '${R}profil.html'; return; }
    const uid = _currentUser.uid, videoId = videoData.videoId;
    const saving = !_savedVideoIds.has(videoId);
    btn.disabled = true;
    try {
      if (saving) { await saveVideo(uid, videoData); _savedVideoIds.add(videoId); btn.classList.add('saved'); btn.title=${JSON.stringify(SAVEL.unsave)}; }
      else { await unsaveVideo(uid, videoId); _savedVideoIds.delete(videoId); btn.classList.remove('saved'); btn.title=${JSON.stringify(SAVEL.save)}; }
    } catch (e) { console.error('[Albexia] save vidéo :', e); }
    btn.disabled = false;
  };

  window._refreshSaveBtns = window._refreshSaveBtnsTuto = function() {
    document.querySelectorAll('.btn-save-video[data-video-id]').forEach(btn => {
      const saved = _savedVideoIds.has(btn.dataset.videoId);
      btn.classList.toggle('saved', saved);
      btn.title = saved ? ${JSON.stringify(SAVEL.unsave)} : ${JSON.stringify(SAVEL.save)};
    });
  };
</script>`;
}

// ── Page vitrine : tutoriels/ (structure identique à l'ancien tutoriels.html) ──
function generateVideothequeHub(toolsAvecVideos, tousOutils = []) {
  const canonicalUrl = `${SITE_ORIGIN}/tutoriels/`;
  const titleTag = `Tutoriels vidéo IA : apprendre ChatGPT, Midjourney et plus | Albexia`;
  const metaDesc = `Toute la vidéothèque Albexia : des tutoriels vidéo gratuits, en français, pour apprendre à utiliser les meilleurs outils IA.`;
  const totalVideos = toolsAvecVideos.reduce((s, t) => s + (t.videotheque||[]).length, 0);
  const esc = vtAttrEsc;
  const cartesHTML = toolsAvecVideos.map((t, i) => tutoCatalogCardHTML(t, tousOutils, i)).join('\n');
  const catMap = new Map();
  toolsAvecVideos.forEach(t => {
    const c = (t.category || '').trim(); if (!c) return;
    const k = slugify(c);
    catMap.set(k, { nom: c, n: (catMap.get(k)?.n || 0) + 1 });
  });
  const pillsHTML = [...catMap.entries()].sort((a, b) => b[1].n - a[1].n)
    .map(([k, c]) => `<button type="button" class="th-pill" data-cat="${k}"><span data-txt-fr="${esc(c.nom)}" data-txt-en="${esc(categoryName(c.nom, 'en'))}" data-txt-es="${esc(categoryName(c.nom, 'es'))}">${esc(c.nom)}</span><span class="th-pill-n">${c.n}</span></button>`).join('');

  // Tutoriel du jour : une vidéo réelle de la vidéothèque, qui change chaque jour (à chaque génération)
  const tousVideos = toolsAvecVideos.flatMap(t => (t.videotheque || []).filter(v => v && v.youtube_id).map(v => ({ v, t })));
  const choix = tousVideos.length ? tousVideos[Math.floor(Date.now() / 86400000) % tousVideos.length] : null;
  let vedetteHTML = '';
  if (choix) {
    const { v, t } = choix;
    const lien = vtLienOutil(t, tousOutils);
    const yt = esc(v.youtube_id), titre = esc(v.titre);
    vedetteHTML = `<section class="th-day" aria-labelledby="th-day-t">
  <div class="th-day-head">
    <div class="th-day-label"><span class="th-live"><span class="th-live-ping"></span><span class="th-live-dot"></span></span><h2 id="th-day-t" data-i18n="tuto.dayLabel">Tutoriel du jour</h2></div>
    ${v.duree ? `<span class="th-mono">${esc(v.duree)} min</span>` : ''}
  </div>
  <div class="th-day-grid">
    <div class="th-player">
      <img src="https://img.youtube.com/vi/${yt}/hqdefault.jpg" alt="${titre}" loading="lazy">
      <button type="button" id="th-play" class="th-play" data-yt="${yt}" data-titre="${titre}" aria-label="${titre}"><svg width="30" height="30" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></button>
      <div class="th-player-bar"><span data-i18n="tuto.preview">Aperçu vidéo</span>${v.duree ? `<span class="th-mono">00:00 / ${esc(v.duree)}</span>` : ''}<span class="th-ptags"><span>${esc(t.name)}</span><span ${vtTxtAttrs(t, lien.vues, 'category')}>${esc(t.category || '')}</span></span></div>
    </div>
    <div class="th-day-meta">
      <p class="th-by"><strong>${v.canal ? `<span data-i18n="tuto.by">Par</span> ${esc(v.canal)}` : ''}</strong>${v.canal ? ' · ' : ''}<a ${lien.attrs}>${esc(t.name)}</a></p>
      <h3 class="th-day-title">${esc(v.titre)}</h3>
      <p class="th-day-desc" ${vtTxtAttrs(t, lien.vues, 'description')}>${esc(t.description || '')}</p>
      <div class="th-actions">
        <button type="button" id="th-watch" class="th-btn th-btn-main" data-yt="${yt}" data-titre="${titre}"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg><span data-i18n="tuto.watch">Regarder la vidéo</span></button>
        <button type="button" id="th-save" class="th-btn" data-yt="${yt}" aria-pressed="false"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 5a2 2 0 012-2h10a2 2 0 012 2v16l-7-3.5L5 21V5z"/></svg><span id="th-save-l">Enregistrer</span></button>
      </div>
    </div>
  </div>
</section>`;
  }

  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8" />
  <script src="${R}js/theme.js"></script>
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${titleTag}</title>
  <meta name="description" content="${metaDesc}" />
  <meta name="robots" content="index, follow" />
  <link rel="canonical" href="${canonicalUrl}" />
  <meta property="og:title"       content="${titleTag}" />
  <meta property="og:description" content="${metaDesc}" />
  <meta property="og:type"        content="website" />
  <meta property="og:url"         content="${canonicalUrl}" />
  <script type="application/ld+json">
  { "@context": "https://schema.org", "@type": "CollectionPage", "name": "Tutoriels IA en vidéo – Albexia", "publisher": { "@type": "Organization", "name": "Albexia", "url": "${SITE_ORIGIN}" } }
  </script>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500;9..144,600;9..144,700&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="${R}css/style.css" />
  <link rel="stylesheet" href="${R}css/tutoriels-hub.css" />
  <link rel="stylesheet" href="${R}css/themes.css">
</head>
<body class="tuto-hub">

<div id="site-header"></div>

<main class="th-page">

<section class="th-hero">
  <div class="th-hero-text">
    <div>
      <h1 data-i18n="tuto.heroTitle2">Explorez le futur de l'IA avec nos tutoriels</h1>
      <p data-i18n="tuto.heroDesc" data-vars='{"n":${toolsAvecVideos.length}}'>Plus de ${toolsAvecVideos.length} outils répertoriés et expliqués en vidéo par la communauté. Gratuit, en français, pour tous les niveaux.</p>
    </div>
    <div id="tuto-hero-stats" class="th-stats">
      <div class="th-stat"><b>${toolsAvecVideos.length}</b><span data-i18n="tuto.statTools">Outils référencés</span></div>
      <div class="th-stat"><b>${totalVideos}</b><span data-i18n="tuto.statVideos">Tutoriels sélectionnés</span></div>
      <div class="th-stat"><b>100%</b><span data-i18n="tuto.statFree">Accès gratuit</span></div>
    </div>
  </div>
  <div class="th-hero-img"><img src="${R}medias/blog/1791036272614.jpg" alt="Tutoriels IA" fetchpriority="high" decoding="async"></div>
</section>

${vedetteHTML}

<div class="th-search">
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"/></svg>
  <input id="tuto-recherche" type="search" autocomplete="off" aria-label="Rechercher" placeholder="Rechercher un outil, une catégorie…" />
</div>

<section class="th-cats" aria-labelledby="th-cats-t">
  <div class="th-cats-head">
    <h2 id="th-cats-t" data-i18n="tuto.catsExplore">Explorer par catégorie</h2>
    <span id="th-active" class="th-mono"></span>
  </div>
  <div class="th-pills" id="th-pills">
    <button type="button" class="th-pill actif" data-cat="all"><span data-i18n="tuto.catAll">Toutes les catégories</span><span class="th-pill-n">${toolsAvecVideos.length}</span></button>
    ${pillsHTML}
    <button type="button" id="th-more" class="th-more" aria-expanded="false" hidden><span></span></button>
  </div>
</section>

<section id="catalogue-section" class="th-catalog">
  <div class="th-catalog-head">
    <h2 data-i18n="tuto.catalogTitle">Catalogue des outils</h2>
    <span id="th-results" class="th-muted"></span>
  </div>
  <div id="tuto-grille" class="th-grid">
${cartesHTML}
  </div>
  <div id="th-pager" class="th-pager">
    <div id="th-info" class="th-mono"></div>
    <div class="th-pager-btns">
      <button type="button" id="th-less" class="th-btn" hidden><span></span></button>
      <button type="button" id="th-loadmore" class="th-btn th-btn-main"><span></span><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 9l-7 7-7-7"/></svg></button>
    </div>
  </div>
  <div id="tuto-vide" class="th-empty" hidden>
    <p data-i18n="tuto.emptyMsg">Aucun outil ne correspond à votre recherche.</p>
    <button type="button" id="th-reset" class="th-btn" data-i18n="tuto.reset">Réinitialiser les filtres</button>
  </div>
</section>

${tutoEditorialHTML()}
${tutoFaqHTML()}

</main>

${tutoPlayerModalHTML()}


${sharedJS()}
${tutoFirestoreModuleHTML('hub')}
<script src="${R}js/header.js" defer></script>
<script src="${R}js/footer.js" defer></script>
<script src="${R}js/i18n.js"></script>
<script>
  /* Substitue {n} / {tool} dans les textes i18n marqués data-vars (après i18n.js) */
  window.tutoApplyVars = function (lang) {
    lang = lang || (window.detecterLangue ? window.detecterLangue() : 'fr');
    document.querySelectorAll('[data-vars]').forEach(function (el) {
      var s = window.t(el.getAttribute('data-i18n'), lang);
      try {
        var v = JSON.parse(el.getAttribute('data-vars'));
        Object.keys(v).forEach(function (k) { s = s.split('{' + k + '}').join(v[k]); });
      } catch (e) {}
      el.textContent = s;
    });
    var ph = document.getElementById('tuto-recherche'); if (ph) ph.placeholder = window.t('tuto.searchPh', lang);
    /* Description et catégorie de chaque outil : version de la langue choisie (repli FR) */
    document.querySelectorAll('[data-txt-fr]').forEach(function (el) {
      el.textContent = el.getAttribute('data-txt-' + lang) || el.getAttribute('data-txt-fr');
    });
    /* Les liens « Voir tous les tutoriels » suivent la langue choisie */
    document.querySelectorAll('[data-href-fr]').forEach(function (a) {
      a.href = a.getAttribute('data-href-' + lang) || a.getAttribute('data-href-fr');
    });
    if (window.thRender) window.thRender();
  };
  window.onLangueChange = window.tutoApplyVars;
  document.addEventListener('DOMContentLoaded', function () { window.tutoApplyVars(); });
</script>
<script src="${R}js/tutoriels.js"></script>
</body>
</html>`;
}

// Meta description des pages vidéothèque : préfixe fixe par langue, puis la
// première phrase de la description de l'outil si elle fait 120 caractères au plus.
// Sinon, le préfixe seul. La balise n est jamais coupée en plein milieu d'une phrase.
function metaDescTutoriel(L, tool, n) {
  const prefixe = L.metaPrefix.replace(/\{tool\}/g, tool.name).replace(/\{n\}/g, n);
  const premiere = String(tool.description || '').trim().split(/(?<=[.!?])\s+/)[0] || '';
  return (premiere && premiere.length <= 120) ? `${prefixe} ${premiere}` : prefixe;
}

// Nettoyage minimal de la description YouTube pour le JSON-LD : liens, emojis,
// marques de mise en forme (**) et caractères invisibles. Aucun appel API.
// Si le résultat fait moins de 60 caractères, on revient au titre.
function descriptionVideoPropre(v) {
  const brut = String(v.description_video || '');
  const propre = brut
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/gu, '')
    .replace(/\*\*/g, '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return propre.length >= 60 ? propre : (v.titre || '');
}

// ── Page dédiée : vidéothèque d'un outil (structure identique à tutoriel-outil.html) ──
function generateVideothequePage(tool, allToolsAvecVideo, opts = {}) {
  const info = toolVideothequeFolder(tool);
  if (!info) return null;
  const videos = tool.videotheque || [];
  if (!videos.length) return null;

  const { plan, langue, slug } = info;
  const toolId = String(tool.id || slug);
  const L = tutoL(langue);
  const fill = (t) => t.replace(/\{tool\}/g, tool.name).replace(/\{n\}/g, videos.length);
  const ficheUrl = opts.ficheUrl || `${R}tools/${plan}/${langue}/${slug}/`;
  const langueUrls = opts.langueUrls || { [langue]: `${SITE_ORIGIN}/tools/${plan}/${langue}/${slug}/tutoriels/` };
  const { canonicalUrl, hreflangTags, ogLocale, ogLocaleAlternates } = seoHeadTags(langue, langueUrls);
  const titleTag = fill(L.title);
  const metaDesc = metaDescTutoriel(L, tool, videos.length);
  const videosHTML = videos.map(v => carteVideoHTML(v, tool, langue)).join('');
  const tagsHTML = (tool.tags||[]).map(t => `<span class="tuto-tag">${t}</span>`).join('');

  // Module Firestore : injecte l'id réel de l'outil dans _chargerNoteReelle()
  const firestoreModule = tutoFirestoreModuleHTML('tool', langue).replace('__OUTIL_ID__', toolId);

  return `<!DOCTYPE html>
<html lang="${langue}">
<head>
  <meta charset="UTF-8" />
  <script src="${R}js/theme.js"></script>
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${titleTag}</title>
  <meta name="description" content="${metaDesc}" />
  <meta name="robots" content="index, follow" />
  <link rel="canonical" href="${canonicalUrl}" />
${hreflangTags}
  <meta property="og:locale" content="${ogLocale}" />
${ogLocaleAlternates}
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="Albexia" />
  <meta property="og:title" content="${titleTag}" />
  <meta property="og:description" content="${metaDesc}" />
  <meta property="og:url" content="${canonicalUrl}" />
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "ItemList",
    "name": ${JSON.stringify(fill(L.ld))},
    "itemListElement": [
${videos.map((v, i) => `      { "@type": "VideoObject", "position": ${i+1}, "name": ${JSON.stringify(v.titre)}, "description": ${JSON.stringify(descriptionVideoPropre(v))}, "thumbnailUrl": "https://img.youtube.com/vi/${v.youtube_id}/mqdefault.jpg", "embedUrl": "https://www.youtube.com/embed/${v.youtube_id}"${v.date_publication ? `, "uploadDate": ${JSON.stringify(v.date_publication)}` : ''} }`).join(',\n')}
    ]
  }
  </script>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500;9..144,600;9..144,700&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="${R}css/style.css" />
  <link rel="stylesheet" href="${R}css/tutoriels-hub.css" />
  <link rel="stylesheet" href="${R}css/themes.css">
</head>
<body class="tuto-outil">

${navHTML(langue)}



<section class="outil-hero">
  <a href="${ficheUrl}" id="lien-retour" class="outil-retour">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>
    ${fill(L.back)}
  </a>
  <div class="outil-hero-inner">
    <div class="outil-logo-wrap">
      <div id="outil-logo" class="outil-logo-grand" style="background:var(--bg3);color:var(--text);overflow:hidden;padding:0;">
        <img src="${tool.favicon || ''}" alt="${tool.name}" width="48" height="48" loading="lazy" style="display:block;" onerror="this.replaceWith(Object.assign(document.createElement('span'),{textContent:'${tool.emoji||'🤖'}'}))">
      </div>
    </div>
    <div class="outil-hero-infos">
      <div class="outil-hero-top">
        <span id="outil-cat" class="outil-cat-badge">${categoryName(tool.category||'', langue)}</span>
      </div>
      <h1 id="outil-h1" class="outil-h1">${fill(L.h1)}</h1>
      <p id="outil-sous-titre" class="outil-sous-titre">${tool.description||''}</p>
      <div id="outil-note" class="outil-note"></div>
      <div id="outil-tags" class="tuto-card-tags" style="margin-top:14px;padding:0;">${tagsHTML}</div>
    </div>
  </div>
</section>

<div class="outil-filtres-wrap">
  <div class="outil-filtres-bar">
    <div id="wrap-duree" class="filtres-duree-wrap">
      <div class="duree-container">
        <button id="btn-duree-dropdown" class="filtre-btn filtre-btn-duree" onclick="toggleDureeDropdown()">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
          <span id="btn-duree-label">${L.duration}</span>
          <svg class="duree-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>
        </button>
        <div id="duree-dropdown" class="duree-dropdown">
${[[0,999999,'all'],[0,600,'lt10'],[600,1200,'r1020'],[1200,1800,'r2030'],[1800,2700,'r3045'],[2700,3600,'r4560'],[3600,999999,'gt1h']].map(([mn,mx,k]) => `          <button class="duree-option${k==='all'?' actif':''}" data-min="${mn}" data-max="${mx}" onclick="setFiltreDuree(${mn},${mx},this,'${L[k]}')">${L[k].replace('<','&lt;')}</button>`).join('\n')}
        </div>
      </div>
    </div>
    <span id="outil-video-count" class="filtres-count">${(videos.length>1 ? L.resMany : L.resOne).replace('{n}', videos.length)}</span>
    <button class="tuto-btn-soumettre filtre-soumettre" onclick="ouvrirModalSoumission('${toolId}','${tool.name.replace(/'/g,"&#39;")}')">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
      ${L.submitVideo}
    </button>
  </div>
</div>

<div class="outil-grille-wrap">
  <div id="outil-video-grille" class="outil-video-grille">
${videosHTML}
  </div>
</div>

${tutoPlayerModalHTML(langue)}
${tutoSoumissionModalHTML(allToolsAvecVideo, langue)}

${footerHTML(langue)}
${sharedJS()}
${firestoreModule}
<script src="${R}js/tutoriel-outil.js"></script>
</body>
</html>`;
}

// ════════════════════════════════════════════════════════════
// MAIN
// ════════════════════════════════════════════════════════════
// Dépendances passées au générateur unique de fiche (évite un require circulaire).
const FICHE_DEPS = { esc: escHtml, slugify, seoHeadTags, toolLangueUrls, toolFicheUrl,
  navHTML, navDynamicHTML, footerHTML, faqJS, tutorialJS, sharedJS, R };

// ── Alternatives : calcul unique par famille d'outil (FR / EN / ES) ──
// Une « famille » = le document FR d'un outil et ses versions EN/ES.
// Le classement est calculé une seule fois par famille ; chaque langue prend ses propres
// documents dans cet ordre, donc le classement est identique dans les trois langues.
// Publié = status === 'active' (valeur écrite par enrichir-outils.js et check-liens.js).
function hashSlugAlt(str) {
  let h = 2166136261;
  for (const c of String(str)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function rngAlt(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function slugFicheAlt(t) { return t.slug_articles || slugify(t.name || ''); }
function familleIdAlt(t) {
  if (t.traductions && t.traductions.fr) return t.traductions.fr;
  const l = t.langue || 'fr';
  if (l !== 'fr' && String(t.id || '').endsWith('-' + l)) return String(t.id).slice(0, -(l.length + 1));
  return String(t.id);
}
function publieAlt(t) {
  return t.status === 'active' && t.generer_fiche !== false && !!t.name;
}
function hostAlt(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
}
function dossierAlt(t) {
  return t.plan === 'featured' ? 'featured' : t.plan === 'starter' ? 'starter' : 'standard';
}
function resumeAlt(text, max) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const coupe = t.slice(0, max);
  return coupe.slice(0, coupe.lastIndexOf(' ') > 0 ? coupe.lastIndexOf(' ') : max).trim() + '…';
}

/**
 * Notes par famille, en comptant chaque utilisateur une seule fois pour toute la famille.
 * reviews : [{ uid, toolSlug, rating, ts, flagged }] (collection `reviews`, lue une fois par build)
 */
function notesParFamille(reviews, slugToFam) {
  const parFam = new Map();
  for (const r of reviews) {
    if (!r || !r.uid || r.flagged || typeof r.rating !== 'number') continue;
    const fid = slugToFam.get(r.toolSlug);
    if (!fid) continue;
    if (!parFam.has(fid)) parFam.set(fid, new Map());
    const m = parFam.get(fid);
    const prev = m.get(r.uid);
    if (!prev || (r.ts || 0) >= prev.ts) m.set(r.uid, { rating: r.rating, ts: r.ts || 0 });
  }
  const notes = new Map();
  for (const [fid, m] of parFam) {
    const vals = [...m.values()].map(x => x.rating);
    const count = vals.length;
    notes.set(fid, { avg: count ? vals.reduce((x, y) => x + y, 0) / count : null, count });
  }
  return notes;
}

// Clé de comparaison des catégories : libellés variants (« Vidéo & animation », « Vidéo et animation »,
// « Vidéo ») doivent se retrouver dans le même groupe pour les alternatives. Connecteurs ignorés.
function cleCategorieAlt(valeur) {
  if (!valeur) return '';
  return slugifyFallback(canonicalCategory(valeur)).split('-')
    .filter(w => w && !['et', 'and', 'y'].includes(w)).join('-');
}
// Nom d'outil comparable : casse, accents, ponctuation et espaces ignorés (« Claude AI » ≈ « claude ai »).
function cleNomAlt(nom) {
  return String(nom || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
/** Calcule le classement de toutes les familles publiées. */
function calculerAlternatives(tools, reviews) {
  const familles = new Map();
  const slugToFam = new Map();
  // Toutes les fiches générées (sauf « a_enrichir ») reçoivent leurs alternatives ;
  // seuls les outils publiés (« active ») peuvent être proposés comme alternative.
  for (const t of tools) {
    if (!t.name || t.generer_fiche === false || t.status === 'a_enrichir') continue;
    const fid = familleIdAlt(t);
    if (!familles.has(fid)) familles.set(fid, { id: fid, docs: {}, proposable: false });
    familles.get(fid).docs[t.langue || 'fr'] = t;
    if (publieAlt(t)) familles.get(fid).proposable = true;
    slugToFam.set(slugFicheAlt(t), fid);
  }
  const notes = notesParFamille(reviews, slugToFam);
  // Avis récents par famille : un par utilisateur (le plus récent), sans signalés ni avis vides, 5 maximum
  const avisParFam = new Map();
  const derniers = new Map();
  for (const r of reviews) {
    if (!r || !r.uid || r.flagged || !String(r.comment || '').trim()) continue;
    const fid = slugToFam.get(r.toolSlug);
    if (!fid) continue;
    const cle = fid + '|' + r.uid;
    const prev = derniers.get(cle);
    if (!prev || (r.ts || 0) >= (prev.ts || 0)) derniers.set(cle, r);
  }
  for (const r of derniers.values()) {
    if (!avisParFam.has(slugToFam.get(r.toolSlug))) avisParFam.set(slugToFam.get(r.toolSlug), []);
    avisParFam.get(slugToFam.get(r.toolSlug)).push({ nom: r.displayName || 'Anonyme', note: r.rating, texte: String(r.comment).trim().slice(0, 500), date: r.ts || 0 });
  }
  for (const [fid, liste] of avisParFam) avisParFam.set(fid, liste.sort((x, y) => y.date - x.date).slice(0, 5));
  const classement = new Map();
  // Doc de référence d'une famille : la version FR, sinon la première langue disponible.
  const docRef = fam => fam.docs.fr || Object.values(fam.docs)[0] || null;
  const cleSous = doc => cleCategorieAlt(doc.sous_categorie || '');
  for (const [fid, fam] of familles) {
    const ref = docRef(fam);
    if (!ref || !ref.category) { classement.set(fid, []); continue; }
    const cle = cleCategorieAlt(ref.category);
    const sousCle = cleSous(ref);
    // Candidats : même catégorie (sous-catégorie prioritaire, testée plus bas)
    const candidats = [...familles.values()].filter(g => {
      const gd = docRef(g);
      return g.id !== fid && g.proposable && gd && cleCategorieAlt(gd.category) === cle && publieAlt(gd);
    });
    const note = id => notes.get(id) || { avg: null, count: 0 };
    const nomDe = g => (docRef(g).name || '');
    // 1) même sous-catégorie, 2) autres de la même catégorie
    const memeSous = c => sousCle && cleSous(docRef(c)) === sousCle;
    const trier = liste => {
      const avec = liste.filter(g => note(g.id).count > 0)
        .sort((x, y) => (note(y.id).avg - note(x.id).avg)
          || (note(y.id).count - note(x.id).count)
          || nomDe(x).localeCompare(nomDe(y)));
      const sans = liste.filter(g => note(g.id).count === 0).sort((x, y) => String(x.id).localeCompare(String(y.id)));
      const rng = rngAlt(hashSlugAlt(slugFicheAlt(ref)));   // graine stable : même résultat tant que les données ne changent pas
      for (let i = sans.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [sans[i], sans[j]] = [sans[j], sans[i]];
      }
      return [...avec, ...sans];
    };
    const ordre = [...trier(candidats.filter(memeSous)), ...trier(candidats.filter(g => !memeSous(g)))];
    classement.set(fid, ordre.map(g => g.id));
  }
  const parNom = new Map();
  for (const [fid, fam] of familles) if (fam.docs.fr) parNom.set(cleNomAlt(fam.docs.fr.name), fid);
  return { familles, classement, notes, parNom, avis: avisParFam };
}

/** Alternatives d'une fiche dans sa propre langue : 6 maximum, avec les données nécessaires aux cartes. */
function alternativesPourFiche(t, calcul) {
  const fid = familleIdAlt(t);
  const langue = t.langue || 'fr';
  const sortie = [];
  // Option C : d'abord la liste validée à la main (champ alternatives_validees, sur le document FR),
  // puis le calcul automatique (catégorie + notes) pour compléter jusqu'à 6. Sans doublon, sans l'outil lui-même.
  const fam = calcul.familles.get(fid);
  const brut = fam && fam.docs.fr ? fam.docs.fr.alternatives_validees : null;
  const voulues = Array.isArray(brut) ? brut : String(brut || '').split(',');
  const valides = voulues.map(n => String(n).trim()).filter(Boolean)
    .map(n => ({ n, id: calcul.parNom.get(cleNomAlt(n)) }))
    .filter(x => { if (!x.id) console.log(`  ⚠ alternative validée introuvable pour « ${fam && fam.docs.fr ? fam.docs.fr.name : fid} » : « ${x.n} » (vérifier l'orthographe, outil publié ?)`); return !!x.id && x.id !== fid; })
    .map(x => x.id);
  const ordre = [...new Set([...valides, ...(calcul.classement.get(fid) || [])])].filter(id => id !== fid);
  for (const gid of ordre) {
    if (sortie.length >= 6) break;
    const doc = calcul.familles.get(gid) && calcul.familles.get(gid).docs[langue];
    if (!doc || !publieAlt(doc)) continue;                // pas de version publiée dans cette langue (ou version en brouillon)
    const n = calcul.notes.get(gid) || { avg: null, count: 0 };
    sortie.push({
      nom: doc.name,
      domaine: hostAlt(doc.url),
      desc: resumeAlt(doc.description, 160),
      logo: doc.logo_url || doc.favicon || '',
      prix: doc.price || '',
      note: n.count ? Math.round(n.avg * 10) / 10 : null,
      avis: n.count,
      href: `/tools/${dossierAlt(doc)}/${langue}/${slugify(doc.name)}/`,
    });
  }
  return sortie;
}

// ── llms.txt (français uniquement) : index des outils, articles, comparatifs et glossaire publiés ──
// Format : titre H1, résumé en blockquote, sections avec liste de liens. Descriptions tronquées à 300 caractères.
// Une description contenant un prix, une date ou une formule commerciale est retirée (le lien reste).
const LLMS_MAX = 300;
const LLMS_INTERDIT = /(\$|€|£)\s?\d|\d\s?(\$|€|£)|\/\s?mois|\/\s?mo\b|\bpar mois\b|\b(19|20)\d{2}\b|\bleader\b|\bmeilleur(e)?s?\b|révolutionnaire|incontesté|par excellence|numéro\s?1|n°\s?1|\b#1\b|\bnumber one\b/i;
function descriptionLlms(texte) {
  const t = resumeAlt(texte, LLMS_MAX);
  return t && !LLMS_INTERDIT.test(t) ? t : '';
}
function genererLlmsTxt(tools, origin, autres = {}) {
  const lignes = [
    '# Albexia',
    '',
    "> Annuaire francophone d'outils d'intelligence artificielle : fiches, tarifs, avantages, limites, alternatives et tutoriels, classés par catégorie.",
    '',
    'Langue : français.',
    '',
  ];
  const lien = (nom, url, desc) => {
    const d = descriptionLlms(desc);
    return d ? `- [${nom}](${url}): ${d}` : `- [${nom}](${url})`;
  };
  // Outils, par catégorie
  const parCategorie = new Map();
  for (const t of tools) {
    if (!publieAlt(t) || (t.langue || 'fr') !== 'fr') continue;
    const cat = canonicalCategory(t.category) || 'Autres';
    if (!parCategorie.has(cat)) parCategorie.set(cat, []);
    parCategorie.get(cat).push(t);
  }
  for (const cat of [...parCategorie.keys()].sort((x, y) => x.localeCompare(y, 'fr'))) {
    lignes.push(`## ${cat}`, '');
    for (const t of parCategorie.get(cat).sort((x, y) => x.name.localeCompare(y.name, 'fr'))) {
      lignes.push(lien(t.name, `${origin}/tools/${dossierAlt(t)}/fr/${slugify(t.name)}/`, t.description));
    }
    lignes.push('');
  }
  // Articles publiés (statut absent ou « publie »), langue française
  const articles = (autres.articles || []).filter(a => a.slug && a.title && (!a.statut || a.statut === 'publie') && (!a.langue || a.langue === 'fr'));
  if (articles.length) {
    lignes.push('## Articles', '');
    for (const a of articles.sort((x, y) => String(x.title).localeCompare(String(y.title), 'fr'))) {
      lignes.push(lien(a.title, `${origin}/articles/fr/${a.slug}/`, a.excerpt || ''));
    }
    lignes.push('');
  }
  // Comparatifs (titre construit à partir des noms des deux outils quand ils existent)
  const nomParSlug = new Map(tools.filter(publieAlt).map(t => [slugify(t.name), t.name]));
  const comparatifs = (autres.comparaisons || []).filter(c => c.slug && c.outil_a_slug && c.outil_b_slug);
  if (comparatifs.length) {
    lignes.push('## Comparatifs', '');
    for (const c of comparatifs) {
      const titre = `${nomParSlug.get(c.outil_a_slug) || c.outil_a_slug} vs ${nomParSlug.get(c.outil_b_slug) || c.outil_b_slug}`;
      lignes.push(lien(titre, `${origin}/comparateur/${c.slug}/`, c.description || ''));
    }
    lignes.push('');
  }
  // Glossaire publié (français)
  const termes = (autres.glossaire || []).filter(g => g.slug && g.terme && g.status === 'publie');
  if (termes.length) {
    lignes.push('## Glossaire', '');
    for (const g of termes.sort((x, y) => String(x.terme).localeCompare(String(y.terme), 'fr'))) {
      lignes.push(lien(g.terme, `${origin}/glossaire/${g.slug}/`, g.definitionFlash || ''));
    }
    lignes.push('');
  }
  return lignes.join('\n');
}

// Page niche écrite depuis un bloc de catégorie (marqueur dans le HTML).
function estPageBlocCategorie(dossier) {
  const f = path.join(dossier, 'index.html');
  try { return fs.readFileSync(f, 'utf8').includes('<!-- source: bloc-categorie -->'); } catch { return false; }
}

// ── Niches de catégorie : texte saisi dans l'admin → structure ──
// Une niche par bloc, blocs séparés par une ligne « === ». Dans un bloc :
//   1) titre  2) nombre d'outils  3) slug de la page
//   puis des paragraphes (séparés par une ligne vide)
//   « Outils : slug1, slug2 »            → outils de la niche
//   « Q : question » / « R : réponse »   → FAQ (5 max)
// 12 niches max. Retourne null si vide.
function parseNichesCategorie(texte) {
  const blocs = String(texte || '').split(/^\s*===\s*$/m).map(b => b.trim()).filter(Boolean);
  const niches = [];
  for (const bloc of blocs) {
    // Balise <title>…</title> optionnelle : titre SEO propre à cette niche (retirée du texte avant analyse).
    const mtitle = bloc.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const titreSeo = mtitle ? mtitle[1].replace(/<[^>]*>/g, '').trim() : '';
    const lignes = bloc.replace(/<title[^>]*>[\s\S]*?<\/title>/i, '').trim().split(/\r?\n/);
    // « Titre : » en préfixe est accepté (retiré du titre affiché).
    const titre = (lignes.shift() || '').trim().replace(/^Titre\s*:\s*/i, '');
    const compte = (lignes.shift() || '').trim();
    const slug = (lignes.shift() || '').trim();
    if (!titre || !slug) continue;
    const paragraphes = []; let para = []; const outils = []; const faq = []; let q = null; let meta = ''; let titreSeoLigne = '';
    for (const l0 of [...lignes, '']) {
      const l = l0.trim();
      const mo = l.match(/^Outils\s*:\s*(.+)$/i);
      const mq = l.match(/^Q\s*:\s*(.+)$/i);
      const mr = l.match(/^R\s*:\s*(.+)$/i);
      const ms = l.match(/^Titre SEO\s*:\s*(.+)$/i);
      if (ms) { titreSeoLigne = ms[1].trim(); continue; }
      const mm = l.match(/^Meta\s*:\s*(.+)$/i);
      if (mm) { meta = mm[1].trim(); continue; }
      if (mo) { outils.push(...mo[1].split(',').map(s => s.trim()).filter(Boolean)); continue; }
      if (mq) { q = mq[1].trim(); continue; }
      if (mr && q) { faq.push({ question: q, reponse: mr[1].trim() }); q = null; continue; }
      if (!l) { if (para.length) paragraphes.push(para.join(' ')); para = []; continue; }
      para.push(l);
    }
    niches.push({ titre, titreSeo: titreSeo || titreSeoLigne, compte, slug, paragraphes, meta, outils: [...new Set(outils)], faq: faq.slice(0, 5), description: paragraphes[0] || '', exemples: '' });
  }
  const ok = niches.slice(0, 12); // 12 niches max par catégorie
  return ok.length ? ok : null;
}

// ── Guide et FAQ de catégorie : texte saisi dans l'admin → structure ──
// Guide : 1re ligne = titre ; lignes suivantes avant « ## » = intro ; « ## Titre » suivi du texte = section (4 max).
// FAQ   : « Q : question » puis « R : réponse » (5 max).
// Retourne null si le champ est vide ou incomplet : rien n'est affiché.
function parseGuideCategorie(texte) {
  const lignes = String(texte || '').split(/\r?\n/);
  const titre = (lignes.shift() || '').trim();
  if (!titre) return null;
  const intro = []; const sections = []; let courante = null;
  for (const l of lignes) {
    const h = l.match(/^##\s+(.+)$/);
    if (h) { courante = { titre: h[1].trim(), texte: [] }; sections.push(courante); continue; }
    if (courante) courante.texte.push(l); else intro.push(l);
  }
  const propre = x => x.join('\n').replace(/\n{2,}/g, '\n\n').trim();
  const sectionsOk = sections
    .map(x => ({ titre: x.titre, texte: propre(x.texte) }))
    .filter(x => x.titre && x.texte)
    .slice(0, 4);
  if (!sectionsOk.length) return null;
  return { titre, intro: propre(intro), sections: sectionsOk };
}
function parseFaqCategorie(texte) {
  const lignes = String(texte || '').split(/\r?\n/).map(l => l.trim());
  const items = []; let q = null;
  for (const l of lignes) {
    const mq = l.match(/^Q\s*:\s*(.+)$/i);
    const mr = l.match(/^R\s*:\s*(.+)$/i);
    if (mq) { q = mq[1].trim(); continue; }
    if (mr && q) { items.push({ question: q, reponse: mr[1].trim() }); q = null; }
  }
  const ok = items.filter(x => x.question && x.reponse).slice(0, 5);
  return ok.length ? ok : null;
}

async function main() {
  const state = loadState();
  const newState = { outils: {}, articles: {}, comparaisons: {}, niches: {}, videotheques: {}, glossaire: {}, faq: {} };

  // Page « Voir tous les avis » (tools/avis-outil.html) : régénérée à chaque run avec le même
  // header/footer que les fiches — elle ne peut plus manquer ni devenir obsolète.
  fs.mkdirSync('tools', { recursive: true });
  fs.writeFileSync(path.join('tools', 'avis-outil.html'), avisOutilPageHTML(FICHE_DEPS));

  console.log('📥 Lecture de Firestore (outils)...');
  const snap  = await db.collection('outils').get();
  // Outils pas encore enrichis par l'IA (status 'a_enrichir' explicite) : exclus de TOUTE
  // génération (fiche, alternatives, comparateurs, catégories) tant que l'enrichissement
  // n'est pas terminé. Un doc sans champ status n'est pas concerné (comportement inchangé).
  const docsOutils = snap.docs.filter(d => d.data().status !== 'a_enrichir');
  // Normalisation défensive : un outil « a_enrichir » (pas encore passé par l'IA)
  // peut n'avoir ni emoji, ni catégorie, ni description. Sans valeur par défaut,
  // les templates écrivaient littéralement « undefined ».
  // Statut de la version française de chaque outil (clé = id sans suffixe -en/-es).
  // Une version EN/ES sans statut prend celui de sa version FR, au lieu d'être masquée.
  const statutFrParId = new Map();
  for (const d of docsOutils) {
    const t = d.data();
    if ((t.langue || 'fr') === 'fr' && t.status) statutFrParId.set(d.id, t.status);
  }
  const tools = docsOutils.map(d => {
    const t = d.data();
    const idFr = d.id.replace(/-(en|es)$/, '');
    const statutHerite = (t.langue && t.langue !== 'fr') ? statutFrParId.get(idFr) : undefined;
    return {
      ...t,
      sous_categorie: normaliserSousCategorie(t.sous_categorie),
      id:          d.id,
      name:        t.name || '',
      emoji:       t.emoji || '🤖',
      category:    canonicalCategory(t.category || ''),   // nomenclature fusionnée (voir categorie-template.js)
      description: t.description || '',
      tags:        Array.isArray(t.tags) ? t.tags : [],
      price:       t.price || 'freemium',
      status:      t.status || statutHerite || 'a_enrichir',
    };
  }).filter(t => t.name);
  console.log(`✓ ${tools.length} documents trouvés`);

  // Nom de l'outil : celui du document FR pour toutes les langues (les noms de marque ne sont pas traduits).
  // Le dossier et l'URL de chaque version en dérivent : une seule adresse de base, donc un seul slug d'avis.
  const nomFrParFamille = new Map();
  for (const t of tools) if ((t.langue || 'fr') === 'fr' && t.name) nomFrParFamille.set(familleIdAlt(t), t.name);
  for (const t of tools) { const nf = nomFrParFamille.get(familleIdAlt(t)); if (nf) t.name = nf; }

  // Alternatives : une lecture de la collection reviews par build (mise en cache pour les 3 langues)
  const reviewsSnap = await db.collection('reviews').get();
  const reviewsList = reviewsSnap.docs.map(d => {
    const r = d.data();
    return { uid: r.uid, toolSlug: r.toolSlug, rating: r.rating, flagged: !!r.flagged,
             comment: r.comment || '', displayName: r.displayName || '',
             ts: r.updatedAt && typeof r.updatedAt.toMillis === 'function' ? r.updatedAt.toMillis() : 0 };
  });
  const calculAlt = calculerAlternatives(tools, reviewsList);
  for (const t of tools) t.alternatives = alternativesPourFiche(t, calculAlt);
  // Note globale : une par outil (utilisateurs uniques, toutes langues), écrite dans le HTML
  for (const t of tools) t.note_globale = calculAlt.notes.get(familleIdAlt(t)) || null;
  // Avis récents et slugs de la famille (pour la section « Avis » écrite dans le HTML et le widget)
  for (const t of tools) {
    const fid = familleIdAlt(t);
    t.avis_recents = calculAlt.avis.get(fid) || [];
    const fam = calculAlt.familles.get(fid);
    t.slugs_famille = fam ? [...new Set(Object.values(fam.docs).map(d => slugFicheAlt(d)))] : [slugFicheAlt(t)];
  }
  console.log(`✓ Alternatives calculées pour ${calculAlt.familles.size} familles d'outils`);

  let generated = 0, skipped = 0, noFiche = 0, unchanged = 0;
  const changedToolIds = new Set(); // pour la cascade vers comparaisons
  // Soumissions dont la fiche vient d'être (re)générée — confirmation renvoyée
  // à la fin du run, lue ensuite par profil.html pour activer le lien
  // "Voir la fiche" (évite les 404 entre l'approbation admin et ce build).
  const soumissionsAMettreAJour = new Set();
  // Flag fiche_generee sur chaque outil : true si la page existe sur le site, false sinon.
  // L'annuaire n'affiche que les outils dont la page existe réellement.
  const outilsAvecFiche = new Map();
  const marquerFiche = (tool, ok) => { if (tool.fiche_generee !== ok) outilsAvecFiche.set(tool.id, ok); };

  // ── Articles créateurs liés à chaque outil (remplacent data/articles.json sur les fiches) ──
  // Limite selon le plan : Starter 3, Featured 5, Gratuit 0. Les plus récents d'abord.
  // Mis dans l'objet outil AVANT le calcul du hash : un nouvel article déclenche la régénération.
  const LIMITE_ARTICLES_PLAN = { starter: 3, featured: 5 };
  const snapArticlesLies = await db.collection('articles_createurs').where('statut', '==', 'publie').get();
  const articlesParOutil = new Map();
  for (const d of snapArticlesLies.docs) {
    const a = { id: d.id, ...d.data() };
    if (!a.outil_id) continue;
    const cle = String(a.outil_id);
    if (!articlesParOutil.has(cle)) articlesParOutil.set(cle, []);
    articlesParOutil.get(cle).push(a);
  }
  for (const tool of tools) {
    const liste = (articlesParOutil.get(String(tool.id)) || [])
      .sort((x, y) => (y.created_at?.seconds || 0) - (x.created_at?.seconds || 0));
    const limite = LIMITE_ARTICLES_PLAN[tool.plan] || 0;
    tool.articles_lies = liste.slice(0, limite).map(a => ({
      titre: a.titre || '',
      categorie: a.categorie || '',
      banniere_url: a.banniere_url || '',
      slug: articleCreateurSlug(a),
    }));
  }

  for (const tool of tools) {
    const toolHash = hashDoc(tool);
    const toolId   = String(tool.id || slugify(tool.name));
    newState.outils[toolId] = { hash: toolHash, updatedAtMs: updatedAtMs(tool) };

    const previousHash = state.outils?.[toolId]?.hash;
    const hasChanged = previousHash !== toolHash;
    if (hasChanged) changedToolIds.add(toolId);

    // Toggle générer_fiche
    if (tool.generer_fiche === false) { noFiche++; marquerFiche(tool, false); continue; }

    const plan   = tool.plan || '';
    const langue = tool.langue || 'fr';
    const slug   = slugify(tool.name);
    if (!slug) { skipped++; continue; }

    let folder;
    if (plan === 'featured') folder = path.join('tools', 'featured', langue, slug);
    else if (plan === 'starter') folder = path.join('tools', 'starter', langue, slug);
    else folder = path.join('tools', 'standard', langue, slug);

    const filePath = path.join(folder, 'index.html');

    // Skip l'écriture si rien n'a changé ET le fichier existe déjà sur disque
    // (le fichier peut manquer après un nettoyage manuel ou un premier run partiel).
    if (!hasChanged && fs.existsSync(filePath)) { unchanged++; marquerFiche(tool, true); continue; }

    let html;
    if (tool.status === 'offline')     html = generateOfflineTakeover(tool, tools);
    else                                html = generateFiche(tool, tools, FICHE_DEPS); // 1 seul template, mêmes sections pour les 3 plans

    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(filePath, html, 'utf8');
    generated++;
    marquerFiche(tool, true);

    if (tool.soumission_id) soumissionsAMettreAJour.add(tool.soumission_id);

    if (generated % 50 === 0) console.log(`  → ${generated} fiches générées...`);
  }

  console.log(`\n✅ Outils — ${generated} régénérée(s), ${unchanged} inchangée(s) (skip), ${noFiche} ignorée(s) (generer_fiche=false), ${skipped} slug vide(s).`);
  console.log(`\nStructure :`);
  console.log(`  tools/featured/fr/{slug}/`);
  console.log(`  tools/featured/en/{slug}/`);
  console.log(`  tools/featured/es/{slug}/`);
  console.log(`  tools/starter/{langue}/{slug}/`);
  console.log(`  tools/standard/{langue}/{slug}/`);

  // ─── FLAG carte_publiee : outils « Aperçu rapide » (sans fiche) ───
  // Vrai seulement pour un outil sans fiche (generer_fiche=false) qui a un nom et un lien officiel.
  // Ainsi la carte n'apparaît qu'après un passage du workflow, jamais avant.
  {
    const cartes = [];
    for (const d of docsOutils) {
      const o = d.data();
      const voulu = o.generer_fiche === false && !!o.name && !!o.url;
      if (o.carte_publiee !== voulu) cartes.push([d.id, voulu]);
    }
    for (let i = 0; i < cartes.length; i += 400) {
      const batch = db.batch();
      for (const [id, v] of cartes.slice(i, i + 400)) {
        batch.set(db.collection('outils').doc(String(id)), { carte_publiee: v }, { merge: true });
      }
      try { await batch.commit(); }
      catch (err) { console.error('⚠️ Erreur flag carte_publiee :', err.message); }
    }
    console.log(`✓ carte_publiee mis à jour pour ${cartes.length} outil(s).`);
  }

  // ─── FLAG fiche_generee SUR LES OUTILS ───
  // Écrit uniquement les changements (pas de timestamp : évite de modifier le hash à chaque run).
  if (outilsAvecFiche.size > 0) {
    const entrees = [...outilsAvecFiche.entries()];
    for (let i = 0; i < entrees.length; i += 400) {
      const batch = db.batch();
      for (const [id, ok] of entrees.slice(i, i + 400)) {
        batch.set(db.collection('outils').doc(String(id)), { fiche_generee: ok }, { merge: true });
      }
      try { await batch.commit(); }
      catch (err) { console.error('⚠️ Erreur flag fiche_generee sur outils :', err.message); }
    }
    console.log(`✓ fiche_generee mis à jour pour ${entrees.length} outil(s).`);
  }

  // ─── CONFIRMATION DE PUBLICATION VERS "soumissions" ───
  // Permet à profil.html de savoir que la fiche existe réellement sur le
  // site (et pas seulement dans Firestore) avant d'afficher un lien cliquable.
  if (soumissionsAMettreAJour.size > 0) {
    console.log(`\n📨 Confirmation de publication pour ${soumissionsAMettreAJour.size} soumission(s)...`);
    const batch = db.batch();
    for (const soumissionId of soumissionsAMettreAJour) {
      batch.set(
        db.collection('soumissions').doc(soumissionId),
        { fiche_generee: true, fiche_generee_le: new Date().toISOString() },
        { merge: true }
      );
    }
    try {
      await batch.commit();
      console.log(`✓ ${soumissionsAMettreAJour.size} soumission(s) confirmée(s).`);
    } catch (err) {
      // Ne doit jamais faire échouer tout le build pour ça (ex. soumission
      // supprimée entre-temps) — on log et on continue.
      console.error('⚠️ Erreur confirmation fiche_generee sur soumissions :', err.message);
    }
  }

  // ─── NETTOYAGE DES FICHES OUTILS ORPHELINES ───
  console.log(`\n🧹 Nettoyage des fiches outils orphelines...`);

  const validToolPaths = new Set();
  for (const tool of tools) {
    if (tool.generer_fiche === false) continue;
    const plan   = tool.plan === 'featured' ? 'featured' : tool.plan === 'starter' ? 'starter' : 'standard';
    const langue = tool.langue || 'fr';
    const slug   = slugify(tool.name);
    if (!slug) continue;
    validToolPaths.add(path.join('tools', plan, langue, slug));
  }

  // Garde-fou : une lecture Firestore en échec renvoie une erreur, pas une liste vide.
  // Si aucun outil n'est lu, on ne supprime rien. Sinon, une fiche dont l'outil a été
  // effacé dans l'admin est bien supprimée, même si plusieurs outils disparaissent.
  const lectureComplete = tools.length > 0;
  if (!lectureComplete) console.log('⚠️  Aucun outil lu dans Firestore : nettoyage des fiches ignoré.');

  let removedTools = 0;
  for (const plan of ['featured', 'starter', 'standard']) {
    const planDir = path.join('tools', plan);
    if (!fs.existsSync(planDir)) continue;
    for (const langue of fs.readdirSync(planDir)) {
      const langueDir = path.join(planDir, langue);
      if (!fs.statSync(langueDir).isDirectory()) continue;
      for (const slugDir of fs.readdirSync(langueDir)) {
        const fullPath = path.join(langueDir, slugDir);
        if (!fs.statSync(fullPath).isDirectory()) continue;
        if (lectureComplete && !validToolPaths.has(fullPath)) {
          fs.rmSync(fullPath, { recursive: true, force: true });
          console.log(`  🗑️  Supprimé : ${fullPath}`);
          removedTools++;
        }
      }
    }
  }
  console.log(`✓ ${removedTools} dossier(s) outil orphelin(s) supprimé(s).`);


  // ════════════════════════════════════════════════════════════
  // VIDÉOTHÈQUE (tutoriels vidéo — indépendant des plans)
  // ════════════════════════════════════════════════════════════
  console.log(`\n🎬 Génération des pages vidéothèque...`);

  let vtGenerated = 0, vtUnchanged = 0, vtSkipped = 0;
  const toolsAvecVideos = [];

  // Passe 1 — collecter tous les outils avec vidéothèque AVANT de générer quoi
  // que ce soit, pour que le <select> du modal soumission liste la bonne liste
  // complète sur chaque page (pas seulement les outils déjà traités dans la boucle).
  for (const tool of tools) {
    const videos = tool.videotheque || [];
    if (!videos.length) continue;
    if (tool.generer_fiche === false) continue;
    if (!toolVideothequeFolder(tool)) continue;
    toolsAvecVideos.push(tool);
  }

  // Passe 2 — générer les pages, en 3 langues statiques (fr / en / es) par vidéothèque.
  // Pour chaque langue : si une traduction de l'outil existe (tool.traductions), on utilise
  // son nom / description / catégorie / tags ; sinon repli sur la langue source. Les vidéos
  // sont les mêmes. Un dossier déjà « possédé » par un document qui a sa propre vidéothèque
  // n'est jamais écrasé.
  const ownedFolders = new Set(toolsAvecVideos.map(t => toolVideothequeFolder(t).folder));
  const writtenFolders = new Set();
  const urlOf = (v) => `${SITE_ORIGIN}/${toolVideothequeFolder(v).folder.replace(/\\/g, '/')}/`;
  const ficheOf = (t, lang) => `${R}tools/${t.plan === 'featured' ? 'featured' : t.plan === 'starter' ? 'starter' : 'standard'}/${t.langue || lang}/${slugify(t.name)}/`;

  for (const tool of toolsAvecVideos) {
    const toolId = String(tool.id || slugify(tool.name));
    newState.videotheques[toolId] = { hash: hashDoc(tool), updatedAtMs: updatedAtMs(tool) };
    const hasChanged = changedToolIds.has(toolId);
    const ownLang = tool.langue || 'fr';

    // Une « vue » par langue (helper partagé avec le hub)
    const views = vtViewsFor(tool, tools);
    // hreflang : les 3 versions de cette vidéothèque
    const langueUrls = {};
    for (const lang of VT_LANGS) langueUrls[lang] = urlOf(views[lang].view);

    for (const lang of VT_LANGS) {
      const { view, fiche } = views[lang];
      const info = toolVideothequeFolder(view);
      if (!info) continue;
      if (lang !== ownLang && (ownedFolders.has(info.folder) || writtenFolders.has(info.folder))) continue;
      writtenFolders.add(info.folder);
      const filePath = path.join(info.folder, 'index.html');
      if (!hasChanged && fs.existsSync(filePath)) { vtUnchanged++; continue; }
      const html = generateVideothequePage(view, toolsAvecVideos, { ficheUrl: ficheOf(fiche, lang), langueUrls });
      if (!html) { vtSkipped++; continue; }
      fs.mkdirSync(info.folder, { recursive: true });
      fs.writeFileSync(filePath, html, 'utf8');
      vtGenerated++;
    }
  }

  console.log(`✅ Vidéothèques outil — ${vtGenerated} régénérée(s), ${vtUnchanged} inchangée(s) (skip), ${vtSkipped} ignorée(s).`);
  console.log(`  tools/{plan}/{fr|en|es}/{slug}/tutoriels/`);

  // ── Page vitrine (hub) — un seul fichier, régénéré à chaque run ──
  // Coût négligeable (une seule écriture) et évite de suivre un hash
  // séparé rien que pour la liste agrégée des outils avec vidéothèque.
  const toolsAvecVideosUniques = deduplicateParNom(toolsAvecVideos)
    .sort((a, b) => (b.videotheque||[]).length - (a.videotheque||[]).length);

  fs.mkdirSync('tutoriels', { recursive: true });
  fs.writeFileSync(path.join('tutoriels', 'index.html'), generateVideothequeHub(toolsAvecVideosUniques, tools), 'utf8');
  console.log(`✅ Page vitrine — tutoriels/ (${toolsAvecVideosUniques.length} outils, régénérée à chaque run).`);

  // ── Nettoyage des vidéothèques orphelines (outil supprimé ou vidéos retirées) ──
  // Dossiers valides = ceux des documents qui ont leur propre vidéothèque + ceux générés
  // pour les autres langues (EN/ES) à partir d'une vidéothèque FR (writtenFolders).
  const validVideothequePaths = new Set([
    ...toolsAvecVideos.map(t => toolVideothequeFolder(t)?.folder).filter(Boolean),
    ...writtenFolders,
  ]);
  let removedVideotheques = 0;
  for (const plan of ['featured', 'starter', 'standard']) {
    const planDir = path.join('tools', plan);
    if (!fs.existsSync(planDir)) continue;
    for (const langue of fs.readdirSync(planDir)) {
      const langueDir = path.join(planDir, langue);
      if (!fs.statSync(langueDir).isDirectory()) continue;
      for (const slugDir of fs.readdirSync(langueDir)) {
        const tutorielsDir = path.join(langueDir, slugDir, 'tutoriels');
        if (!fs.existsSync(tutorielsDir)) continue;
        if (!validVideothequePaths.has(tutorielsDir)) {
          fs.rmSync(tutorielsDir, { recursive: true, force: true });
          console.log(`  🗑️  Supprimé : ${tutorielsDir}`);
          removedVideotheques++;
        }
      }
    }
  }
  console.log(`✓ ${removedVideotheques} vidéothèque(s) orpheline(s) ou vidée(s) supprimée(s).`);

  // ════════════════════════════════════════════════════════════
  // ARTICLES (blog)
  // ════════════════════════════════════════════════════════════
  console.log(`\n📥 Lecture de Firestore (articles)...`);
  const articlesSnap = await db.collection('articles').get();
  const articles = articlesSnap.docs.map(d => {
    const data = d.data();
    return { ...data, category: ArticleCats.normaliser(data.category) || data.category };
  });
  console.log(`✓ ${articles.length} documents trouvés`);

  let articlesGenerated = 0, articlesSkippedNoSlug = 0, articlesSkippedNoCorps = 0, articlesUnchanged = 0;

  const languesMaj = languesAModifiees(articles, state.articles);

  for (const article of articles) {
    const articleHash = hashDoc(article);
    const articleId    = String(article.id || article.slug);
    newState.articles[articleId] = { hash: articleHash, updatedAtMs: updatedAtMs(article) };

    const langue = article.langue || 'fr';
    const slug   = article.slug || slugify(article.title);
    const hasChanged = languesMaj.has(langue);

    if (!slug) { articlesSkippedNoSlug++; continue; }
    // Un article sans corps_html ne doit jamais être publié : ça produirait
    // une page quasi vide, mauvaise pour le SEO et l'expérience utilisateur.
    // (C'est le cas typique juste après la migration depuis blog.json.)
    if (!article.corps_html || !article.corps_html.trim()) { articlesSkippedNoCorps++; continue; }

    const folder   = path.join('articles', langue, slug);
    const filePath = path.join(folder, 'index.html');

    if (!hasChanged && fs.existsSync(filePath)) { articlesUnchanged++; continue; }

    const html = reecrireAnciensDomaines(generateArticle(article, articles));
    if (!html) { articlesSkippedNoSlug++; continue; }

    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(filePath, html, 'utf8');
    articlesGenerated++;
  }

  console.log(`\n✅ Articles — ${articlesGenerated} régénéré(s), ${articlesUnchanged} inchangé(s) (skip), ${articlesSkippedNoCorps} ignoré(s) (corps_html vide), ${articlesSkippedNoSlug} slug vide.`);
  console.log(`\nStructure :`);
  console.log(`  articles/fr/{slug}/`);
  console.log(`  articles/en/{slug}/`);
  console.log(`  articles/es/{slug}/`);

  // ════════════════════════════════════════════════════════════
  //  ARTICLES CRÉATEURS (revendication + rédaction, voir schéma dédié)
  // ════════════════════════════════════════════════════════════
  console.log(`\n📥 Lecture de Firestore (articles_createurs)...`);
  const articlesCreateursSnap = await db.collection('articles_createurs')
    .where('statut', '==', 'publie')
    .get();
  const articlesCreateurs = articlesCreateursSnap.docs.map(d => {
    const data = d.data();
    return { id: d.id, ...data, categorie: ArticleCats.normaliser(data.categorie) || data.categorie };
  });
  console.log(`✓ ${articlesCreateurs.length} article(s) créateur(s) publié(s)`);

  // outilsMap : nom, dossier de plan, url officielle et description par slug
  // — l'url_outil sert au fallback automatique og:image (voir
  // recupererOgImage) quand le créateur n'a pas fourni de bannière manuelle ;
  // la description alimente le bloc CTA de generateArticleCreateur().
  //
  // CORRECTIF : la version précédente indexait par o.slug et lisait o.nom —
  // deux champs qui n'existent pas sur les documents "outils" (qui n'ont
  // que .name ; le slug se calcule toujours via slugify(t.name), comme
  // partout ailleurs dans ce fichier). Toutes les clés valaient donc
  // `undefined`, et outilsMap.get(outil_slug) ne retrouvait jamais rien —
  // le CTA vers l'outil dans les articles créateurs était cassé depuis le
  // début.
  const outilsMap = new Map(
    tools.map(o => [slugify(o.name), {
      nom: o.name,
      dossierPlan: o.plan === 'featured' ? 'featured' : o.plan === 'starter' ? 'starter' : 'standard',
      url_outil: o.url || '',
      description: o.description || '',
    }])
  );

  let articlesCreateursGeneres = 0;
  for (const article of articlesCreateurs) {
    // await ici est volontaire : la boucle reste séquentielle plutôt que
    // Promise.all, pour ne jamais envoyer plusieurs requêtes simultanées
    // vers des sites tiers pendant le build (poli envers leurs serveurs,
    // et plus facile à débugger si un site bloque le run).
    const html = reecrireAnciensDomaines(await generateArticleCreateur(article, outilsMap, articlesCreateurs));
    if (!html) continue;

    const slug = articleCreateurSlug(article);
    const folder = path.join('articles', 'fr', slug);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'index.html'), html, 'utf8');
    articlesCreateursGeneres++;
  }
  console.log(`✅ Articles créateurs — ${articlesCreateursGeneres} généré(s).`);

  // ─── INDEX DES ARTICLES AVEC PAGE HTML ───
  // Lu par js/app.js : l'accueil et le blog n'affichent un article que si sa
  // page existe réellement. Sans cela, une carte pointe vers un 404 tant que
  // gen-fiches n'a pas tourné. Inclut les articles admin ET créateurs.
  const pagesArticlesDisponibles = [];
  for (const article of articles) {
    const langue = article.langue || 'fr';
    const slug   = article.slug || slugify(article.title);
    if (!slug || !article.corps_html || !article.corps_html.trim()) continue;
    if (fs.existsSync(path.join('articles', langue, slug, 'index.html'))) {
      pagesArticlesDisponibles.push(`${langue}/${slug}`);
    }
  }
  for (const article of articlesCreateurs) {
    const slug = articleCreateurSlug(article);
    if (fs.existsSync(path.join('articles', 'fr', slug, 'index.html'))) {
      pagesArticlesDisponibles.push(`fr/${slug}`);
    }
  }
  fs.mkdirSync('articles', { recursive: true });
  fs.writeFileSync(
    path.join('articles', 'publies.json'),
    JSON.stringify({
      genere_le: new Date().toISOString(),
      pages: [...new Set(pagesArticlesDisponibles)].sort(),
    }, null, 2),
    'utf8'
  );
  console.log(`✓ articles/publies.json — ${new Set(pagesArticlesDisponibles).size} page(s) d'article disponible(s).`);

  // ─── NETTOYAGE DES ARTICLES ORPHELINS ───
  console.log(`\n🧹 Nettoyage des articles orphelins...`);

  const validArticlePaths = new Set();
  for (const article of articles) {
    const langue = article.langue || 'fr';
    const slug   = article.slug || slugify(article.title);
    if (!slug || !article.corps_html || !article.corps_html.trim()) continue;
    validArticlePaths.add(path.join('articles', langue, slug));
  }
  // Les articles créateurs vivent dans le même dossier articles/{langue}/{slug}/
  // mais viennent d'une collection Firestore séparée (articles_createurs) —
  // sans cette ligne, le nettoyage ci-dessous les traite comme orphelins
  // et les supprime juste après les avoir générés.
  for (const article of articlesCreateurs) {
    validArticlePaths.add(path.join('articles', 'fr', articleCreateurSlug(article)));
  }

  let removedArticles = 0;
  if (fs.existsSync('articles')) {
    for (const langue of fs.readdirSync('articles')) {
      const langueDir = path.join('articles', langue);
      if (!fs.statSync(langueDir).isDirectory()) continue;
      for (const slugDir of fs.readdirSync(langueDir)) {
        const fullPath = path.join(langueDir, slugDir);
        if (!fs.statSync(fullPath).isDirectory()) continue;
        if (!validArticlePaths.has(fullPath)) {
          fs.rmSync(fullPath, { recursive: true, force: true });
          console.log(`  🗑️  Supprimé : ${fullPath}`);
          removedArticles++;
        }
      }
    }
  }
  console.log(`✓ ${removedArticles} dossier(s) article orphelin(s) supprimé(s).`);

  // ════════════════════════════════════════════════════════════
  // COMPARATEUR (X vs Y)
  // ════════════════════════════════════════════════════════════
  console.log(`\n📥 Lecture de Firestore (comparaisons)...`);
  const comparaisonsSnap = await db.collection('comparaisons').get();
  const comparaisons = comparaisonsSnap.docs.map(d => d.data());
  console.log(`✓ ${comparaisons.length} documents trouvés`);

  let compGenerated = 0, compSkippedNoSlug = 0, compUnchanged = 0, compCascade = 0;

  for (const comp of comparaisons) {
    const compHash = hashDoc(comp);
    const compId   = String(comp.id || comp.slug);
    newState.comparaisons[compId] = { hash: compHash, updatedAtMs: updatedAtMs(comp) };

    const ownHasChanged = state.comparaisons?.[compId]?.hash !== compHash;

    // Cascade : régénérer aussi si l'un des deux outils référencés a changé,
    // pour que note/prix/logo affichés restent synchronisés avec "outils".
    const refA = comp.outil_a_slug;
    const refB = comp.outil_b_slug;
    const referencedToolChanged =
      (refA && changedToolIds.has(refA)) ||
      (refB && changedToolIds.has(refB)) ||
      // Fallback : si les IDs Firestore des outils diffèrent des slugs
      // (selon comment "id" est stocké), on vérifie aussi par nom résolu.
      tools.some(t => (slugify(t.name) === refA || slugify(t.name) === refB)
                    && changedToolIds.has(String(t.id || slugify(t.name))));

    const hasChanged = ownHasChanged || referencedToolChanged;
    if (!ownHasChanged && referencedToolChanged) compCascade++;

    const slug = comp.slug;
    if (!slug) { compSkippedNoSlug++; continue; }

    // FR à la racine (historique) ; EN/ES en sous-dossier de langue.
    const compLangue = comp.langue || 'fr';
    const folder   = compLangue === 'fr' ? path.join('comparateur', slug) : path.join('comparateur', compLangue, slug);
    const filePath = path.join(folder, 'index.html');

    if (!hasChanged && fs.existsSync(filePath)) { compUnchanged++; continue; }

    const html = generateComparaison(comp, tools, comparaisons);
    if (!html) {
      // Comparatif incomplet : on indique précisément ce qui manque (ex. versions EN/ES sans meta ou HTML).
      const manque = [];
      if (!comp.slug) manque.push('slug');
      if (!comp.meta_title) manque.push('balise title');
      if (!comp.meta_description) manque.push('meta description');
      if (!(comp.corps_html || '').trim()) manque.push('contenu HTML');
      console.log(`  ⚠️  Comparatif ${compLangue}/${comp.slug || comp.id} non publié — manque : ${manque.join(', ')}`);
      compSkippedNoSlug++; continue;
    }

    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(filePath, html, 'utf8');
    compGenerated++;
  }

  console.log(`\n✅ Comparateur — ${compGenerated} régénérée(s) (dont ${compCascade} via cascade outil modifié), ${compUnchanged} inchangée(s) (skip), ${compSkippedNoSlug} ignorée(s) (slug vide).`);
  console.log(`\nStructure :`);
  console.log(`  comparateur/{slug}/            (FR)`);
  console.log(`  comparateur/en/{slug}/         (EN)`);
  console.log(`  comparateur/es/{slug}/         (ES)`);

  // ─── NETTOYAGE DES COMPARAISONS ORPHELINES ───
  console.log(`\n🧹 Nettoyage des pages comparateur orphelines...`);

  const validComparaisonPaths = new Set();
  for (const comp of comparaisons) {
    if (!comp.slug) continue;
    const compLangue = comp.langue || 'fr';
    validComparaisonPaths.add(compLangue === 'fr' ? path.join('comparateur', comp.slug) : path.join('comparateur', compLangue, comp.slug));
  }

  let removedComparaisons = 0;
  if (fs.existsSync('comparateur')) {
    // Racine : comparaisons FR (dossiers slug directs). 'page', 'en' et 'es'
    // sont des dossiers réservés (pagination / langues), jamais une comparaison.
    for (const slugDir of fs.readdirSync('comparateur')) {
      if (slugDir === 'page' || slugDir === 'en' || slugDir === 'es') continue;
      const fullPath = path.join('comparateur', slugDir);
      if (!fs.statSync(fullPath).isDirectory()) continue;
      if (!validComparaisonPaths.has(fullPath)) {
        fs.rmSync(fullPath, { recursive: true, force: true });
        console.log(`  🗑️  Supprimé : ${fullPath}`);
        removedComparaisons++;
      }
    }
    // Sous-dossiers de langue : chaque slug à l'intérieur est une traduction.
    for (const lang of ['en', 'es']) {
      const langDir = path.join('comparateur', lang);
      if (!fs.existsSync(langDir)) continue;
      for (const slugDir of fs.readdirSync(langDir)) {
        const fullPath = path.join(langDir, slugDir);
        if (!fs.statSync(fullPath).isDirectory()) continue;
        if (!validComparaisonPaths.has(fullPath)) {
          fs.rmSync(fullPath, { recursive: true, force: true });
          console.log(`  🗑️  Supprimé : ${fullPath}`);
          removedComparaisons++;
        }
      }
    }
  }
  console.log(`✓ ${removedComparaisons} dossier(s) comparateur orphelin(s) supprimé(s).`);

  // ════════════════════════════════════════════════════════════
  // COMPARATEUR — PAGE LISTING PAGINÉE (comparateur/)
  // ════════════════════════════════════════════════════════════
  // Régénérée si : une comparaison a été ajoutée/modifiée/supprimée
  // (le nombre total ou le hash de l'ensemble a changé), ou si le
  // nombre de pages change suite à ça. On la reconstruit entièrement
  // à chaque fois qu'un changement est détecté côté comparaisons —
  // c'est une liste globale, pas un doc individuel qu'on peut hasher
  // isolément de la même façon.
  const comparaisonsValides = comparaisons.filter(c => c.slug);
  // Tri : plus récentes en premier (fallback ordre Firestore si pas de updatedAt)
  const comparaisonsTriees = [...comparaisonsValides].sort((a, b) => updatedAtMs(b) - updatedAtMs(a));
  const totalPages = Math.max(1, Math.ceil(comparaisonsTriees.length / COMPARATEUR_PAR_PAGE));

  // Détection de changement au niveau de la liste : le run a-t-il généré,
  // supprimé, ou fait cascader au moins une comparaison ? Ou bien un outil
  // a-t-il changé (TOOLS_DATA, embarqué dans cette page pour le picker
  // interactif, dépend de TOUS les outils FR, pas seulement ceux référencés
  // par une comparaison) ? Si l'une de ces conditions est vraie, la page
  // doit être reconstruite.
  const listeAChange = compGenerated > 0 || removedComparaisons > 0 || changedToolIds.size > 0;
  // Listing /comparateur/ supprimé : on retire les anciennes pages et on laisse une
  // redirection noindex vers l'accueil à l'adresse /comparateur/ (évite un 404 sur les anciens liens).
  fs.rmSync(path.join('comparateur', 'page'), { recursive: true, force: true });
  fs.mkdirSync('comparateur', { recursive: true });
  fs.writeFileSync(path.join('comparateur', 'index.html'),
    `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><title>Albexia</title>
<link rel="canonical" href="${SITE_ORIGIN}/"><meta name="robots" content="noindex,follow"><meta http-equiv="refresh" content="0;url=${SITE_ORIGIN}/">
<script>location.replace('${SITE_ORIGIN}/')</script></head><body><a href="${SITE_ORIGIN}/">Albexia</a></body></html>`, 'utf8');
  console.log(`\n✅ Listing comparateur supprimé — /comparateur/ redirige vers l'accueil.`);

  // ─── NETTOYAGE DES PAGES DE PAGINATION EXCÉDENTAIRES ───
  // Si le nombre de comparaisons diminue, il faut supprimer les anciennes
  // pages de pagination devenues excédentaires (ex: on avait 3 pages, il
  // n'en faut plus que 2 → comparateur/page/3/ doit disparaître).
  const pageDir = path.join('comparateur', 'page');
  let removedPages = 0;
  if (fs.existsSync(pageDir)) {
    for (const pDir of fs.readdirSync(pageDir)) {
      const pNum = Number(pDir);
      const fullPath = path.join(pageDir, pDir);
      if (!fs.statSync(fullPath).isDirectory()) continue;
      if (isNaN(pNum) || pNum > totalPages || pNum < 2) {
        fs.rmSync(fullPath, { recursive: true, force: true });
        console.log(`  🗑️  Page de pagination excédentaire supprimée : ${fullPath}`);
        removedPages++;
      }
    }
  }
  if (removedPages > 0) console.log(`✓ ${removedPages} page(s) de pagination excédentaire(s) supprimée(s).`);

  // ─── REDIRECTION DEPUIS L'ANCIEN CHEMIN tools/comparateur.html ───
  // L'ancienne page (fetch JS runtime) est remplacée par la génération
  // statique ci-dessus. On garde un fichier de redirection à l'ancien
  // chemin pour ne pas casser les liens externes/backlinks existants.
  const redirectFolder = 'tools';
  fs.mkdirSync(redirectFolder, { recursive: true });
  fs.writeFileSync(path.join(redirectFolder, 'comparateur.html'), `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8" />
  <script src="${R}js/theme.js"></script>
  <title>Redirection — Comparateur | Albexia</title>
  <meta name="robots" content="noindex, follow" />
  <link rel="canonical" href="${SITE_ORIGIN}/" />
  <meta http-equiv="refresh" content="0; url=${R}" />
  <script>window.location.replace('${R}');</script>
  <link rel="stylesheet" href="${R}css/themes.css">
</head>
<body>
  <p>Cette page a été déplacée. Si vous n'êtes pas redirigé automatiquement,
  <a href="${R}">cliquez ici</a>.</p>
</body>
</html>`, 'utf8');
  console.log(`\n↪️  Redirection tools/comparateur.html → comparateur/ écrite.`);

  // ════════════════════════════════════════════════════════════
  // NICHES (micro-niches SEO par métier)
  // ════════════════════════════════════════════════════════════
  // Seules les niches status==='publie' génèrent une page HTML publique —
  // un brouillon reste en Firestore, visible dans l'admin, mais jamais
  // exposé publiquement tant qu'il n'est pas validé.
  console.log(`\n📥 Lecture de Firestore (niches)...`);
  const nichesSnap = await db.collection('niches').get();
  const niches = nichesSnap.docs.map(d => d.data());
  console.log(`✓ ${niches.length} documents trouvés`);

  // Calculé une seule fois pour tout le run (pas par niche) : les pages
  // niches veulent une seule entrée par outil, jamais les 3 variantes de
  // langue — contrairement à la boucle "tools" plus haut qui, elle, a
  // justement besoin de chaque variante pour générer une fiche par langue.
  const toolsUniques = deduplicateParNom(tools);

  let nichesGenerated = 0, nichesSkippedNoSlug = 0, nichesSkippedBrouillon = 0, nichesUnchanged = 0, nichesCascade = 0;

  for (const niche of niches) {
    const nicheHash = hashDoc(niche);
    const nicheId   = nicheDocId(niche);
    newState.niches[nicheId] = { hash: nicheHash, updatedAtMs: updatedAtMs(niche) };

    const ownHasChanged = state.niches?.[nicheId]?.hash !== nicheHash;

    // Cascade : régénérer aussi si l'un des outils référencés a changé
    // (note, favicon, etc.), même si la niche elle-même n'a pas bougé —
    // même logique que pour le comparateur.
    const outilsRefs = niche.outils_slugs || [];
    const referencedToolChanged = outilsRefs.some(slugRef =>
      changedToolIds.has(slugRef) ||
      tools.some(t => slugify(t.name) === slugRef && changedToolIds.has(String(t.id || slugify(t.name))))
    );

    const hasChanged = ownHasChanged || referencedToolChanged;

    const slug = niche.slug;
    if (!slug) { nichesSkippedNoSlug++; continue; }

    // FR à la racine (URLs historiques) ; EN/ES dans niches/{langue}/{slug}/
    const nLangue  = nicheLangue(niche);
    const folder   = nicheDir(nLangue, slug);
    const filePath = path.join(folder, 'index.html');

    // Brouillon, langue inconnue, ou traduction non publiable (FR parent non
    // publié / métier ou intro vides) : aucune page. Le nettoyage orphelin
    // plus bas retire les pages qui existaient avant (dépublication).
    if (!nicheEstPubliee(niche, niches)) {
      nichesSkippedBrouillon++;
      continue;
    }

    // Comptée seulement ici (après le filtre brouillon) pour que le nombre
    // reflète des pages RÉELLEMENT régénérées par cascade, pas des niches
    // brouillon qui référencent aussi un outil modifié sans jamais publier.
    if (!ownHasChanged && referencedToolChanged) nichesCascade++;

    if (!hasChanged && fs.existsSync(filePath)) { nichesUnchanged++; continue; }

    const html = generateNichePage(niche, toolsUniques, niches, tools);
    if (!html) { nichesSkippedNoSlug++; continue; }

    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(filePath, html, 'utf8');
    nichesGenerated++;
  }

  console.log(`\n✅ Niches — ${nichesGenerated} régénérée(s) (dont ${nichesCascade} via cascade outil modifié), ${nichesUnchanged} inchangée(s) (skip), ${nichesSkippedBrouillon} non publiée(s) (brouillon ou traduction incomplète), ${nichesSkippedNoSlug} ignorée(s) (slug vide).`);
  console.log(`\nStructure :`);
  console.log(`  niches/{slug}/          (FR)`);
  console.log(`  niches/en/{slug}/       (EN)`);
  console.log(`  niches/es/{slug}/       (ES)`);

  // ─── NETTOYAGE DES NICHES ORPHELINES OU DÉPUBLIÉES ───
  console.log(`\n🧹 Nettoyage des pages niches orphelines ou dépubliées...`);

  const validNichePaths = new Set();
  for (const niche of niches) {
    if (!nicheEstPubliee(niche, niches)) continue;
    validNichePaths.add(nicheDir(nicheLangue(niche), niche.slug));
  }

  let removedNiches = 0;
  if (fs.existsSync('niches')) {
    for (const entry of fs.readdirSync('niches')) {
      const fullPath = path.join('niches', entry);
      if (!fs.statSync(fullPath).isDirectory()) continue;

      // niches/en et niches/es sont des dossiers de langue réservés :
      // chaque sous-dossier à l'intérieur est une traduction.
      if (entry === 'en' || entry === 'es') {
        for (const slugDir of fs.readdirSync(fullPath)) {
          const subPath = path.join(fullPath, slugDir);
          if (!fs.statSync(subPath).isDirectory()) continue;
          if (!validNichePaths.has(subPath) && !estPageBlocCategorie(subPath)) {
            fs.rmSync(subPath, { recursive: true, force: true });
            console.log(`  🗑️  Supprimé : ${subPath}`);
            removedNiches++;
          }
        }
        if (fs.readdirSync(fullPath).length === 0) fs.rmSync(fullPath, { recursive: true, force: true });
        continue;
      }

      if (!validNichePaths.has(fullPath) && !estPageBlocCategorie(fullPath)) {
        fs.rmSync(fullPath, { recursive: true, force: true });
        console.log(`  🗑️  Supprimé : ${fullPath}`);
        removedNiches++;
      }
    }
  }
  console.log(`✓ ${removedNiches} dossier(s) niche orphelin(s) ou dépublié(s) supprimé(s).`);

  // ════════════════════════════════════════════════════════════
  // GLOSSAIRE IA
  // ════════════════════════════════════════════════════════════
  // Comme les niches : seuls les termes status==='publie' génèrent une
  // page HTML publique. Un terme en brouillon reste visible dans le hub
  // (grille A-Z complète, cohérence pédagogique) mais sous forme de carte
  // NON cliquable — pas de lien vers une page qui n'existe pas.
  console.log(`\n📥 Lecture de Firestore (glossaire)...`);
  const glossaireSnap = await db.collection('glossaire').get();
  const termesGlossaire = glossaireSnap.docs.map(d => d.data());
  console.log(`✓ ${termesGlossaire.length} documents trouvés`);

  let glossGenerated = 0, glossSkippedNoSlug = 0, glossSkippedBrouillon = 0, glossUnchanged = 0, glossCascade = 0;
  let glossaireAnyChange = false;

  for (const terme of termesGlossaire) {
    const termeHash = hashDoc(terme);
    const termeId = String(terme.id || terme.slug);
    newState.glossaire[termeId] = { hash: termeHash, updatedAtMs: updatedAtMs(terme) };

    const ownHasChanged = state.glossaire?.[termeId]?.hash !== termeHash;

    const outilsRefs = terme.outils || [];
    const referencedToolChanged = outilsRefs.some(slugRef =>
      changedToolIds.has(slugRef) ||
      tools.some(t => slugify(t.name) === slugRef && changedToolIds.has(String(t.id || slugify(t.name))))
    );

    const hasChanged = ownHasChanged || referencedToolChanged;
    if (hasChanged) glossaireAnyChange = true;

    const slug = terme.slug;
    if (!slug) { glossSkippedNoSlug++; continue; }

    const folder   = path.join('glossaire', slug);
    const filePath = path.join(folder, 'index.html');

    if (terme.status !== 'publie') {
      glossSkippedBrouillon++;
      continue; // le nettoyage orphelin plus bas retire la page si dépublié
    }

    if (!ownHasChanged && referencedToolChanged) glossCascade++;

    // Langues à générer pour ce terme : FR toujours, EN/ES seulement si
    // traduites (mêmes conditions que dataJS.publie_en/publie_es plus haut).
    const langues = ['fr'];
    if (terme.terme_en && terme.definitionFlash_en) langues.push('en');
    if (terme.terme_es && terme.definitionFlash_es) langues.push('es');

    if (!hasChanged && fs.existsSync(filePath)) { glossUnchanged++; continue; }

    for (const langue of langues) {
      const langFolder = langue === 'fr' ? folder : path.join(folder, langue);
      const langFilePath = path.join(langFolder, 'index.html');
      const html = generateGlossaireTermePage(terme, toolsUniques, termesGlossaire, langue);
      if (!html) continue;
      fs.mkdirSync(langFolder, { recursive: true });
      fs.writeFileSync(langFilePath, html, 'utf8');
    }
    glossGenerated++;
  }

  console.log(`\n✅ Glossaire — ${glossGenerated} régénéré(s) (dont ${glossCascade} via cascade outil modifié), ${glossUnchanged} inchangé(s) (skip), ${glossSkippedBrouillon} en brouillon (non générés), ${glossSkippedNoSlug} ignoré(s) (slug vide).`);
  console.log(`\nStructure :`);
  console.log(`  glossaire/{slug}/ (FR)`);
  console.log(`  glossaire/{slug}/en/ (EN, si traduit)`);
  console.log(`  glossaire/{slug}/es/ (ES, si traduit)`);
  console.log(`  glossaire/ (hub)`);

  // ─── NETTOYAGE DES PAGES GLOSSAIRE ORPHELINES OU DÉPUBLIÉES ───
  console.log(`\n🧹 Nettoyage des pages glossaire orphelines ou dépubliées...`);
  const validGlossairePaths = new Set();
  const validGlossaireLangPaths = new Set();
  for (const terme of termesGlossaire) {
    if (!terme.slug || terme.status !== 'publie') continue;
    validGlossairePaths.add(path.join('glossaire', terme.slug));
    if (terme.terme_en && terme.definitionFlash_en) validGlossaireLangPaths.add(path.join('glossaire', terme.slug, 'en'));
    if (terme.terme_es && terme.definitionFlash_es) validGlossaireLangPaths.add(path.join('glossaire', terme.slug, 'es'));
  }
  let removedGlossaire = 0;
  if (fs.existsSync('glossaire')) {
    for (const slugDir of fs.readdirSync('glossaire')) {
      const fullPath = path.join('glossaire', slugDir);
      if (!fs.statSync(fullPath).isDirectory()) continue;
      if (!validGlossairePaths.has(fullPath)) {
        fs.rmSync(fullPath, { recursive: true, force: true });
        console.log(`  🗑️  Supprimé : ${fullPath}`);
        removedGlossaire++;
        continue;
      }
      // Le dossier slug est valide (FR publié) — vérifie ses sous-dossiers en/es
      for (const langDir of ['en', 'es']) {
        const langPath = path.join(fullPath, langDir);
        if (fs.existsSync(langPath) && !validGlossaireLangPaths.has(langPath)) {
          fs.rmSync(langPath, { recursive: true, force: true });
          console.log(`  🗑️  Supprimé (traduction retirée) : ${langPath}`);
        }
      }
    }
  }
  console.log(`✓ ${removedGlossaire} dossier(s) glossaire orphelin(s) ou dépublié(s) supprimé(s).`);

  // ─── HUB GLOSSAIRE (grille A-Z, tous statuts) ───
  const hubPath = path.join('glossaire', 'index.html');
  if (glossaireAnyChange || removedGlossaire > 0 || !fs.existsSync(hubPath)) {
    const hubHtml = generateGlossaireHub(termesGlossaire.filter(t => t.slug), toolsUniques);
    fs.mkdirSync('glossaire', { recursive: true });
    fs.writeFileSync(hubPath, hubHtml, 'utf8');
    console.log(`✅ Hub glossaire régénéré.`);
  } else {
    console.log(`✅ Hub glossaire — inchangé, régénération non nécessaire.`);
  }

  // ─── FAQ ÉDITORIALES : pages individuelles + hub + nettoyage ───────────
  console.log(`\n📚 Lecture de Firestore (FAQ)...`);
  const faqSnap = await db.collection('faq').get();
  const faqDocs = faqSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  const faqCategoriesSnap = await db.collection('faq_categories').get();
  const faqCategories = faqCategoriesSnap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (a.ordre ?? 0) - (b.ordre ?? 0));
  const hashFaqDoc = data => { const { updatedAt, ...rest } = data || {}; return crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex'); };
  const faqPublished = faqDocs.filter(f => f.status === 'publie' && f.slug);
  const validFaqPaths = new Set();
  // Titre et réponse courte de chaque page FAQ publiée, par langue : pour les « questions associées ».
  const pagesBySlug = Object.fromEntries(faqPublished.map(f => {
    const slugF = slugify(f.slug);
    const par = {};
    for (const lg of ['fr', 'en', 'es']) { const tx = faqTextes(f, lg); if (tx) par[lg] = { titre: tx.titre, reponse_courte: tx.reponse_courte }; }
    return [slugF, par];
  }));
  const planFolder = t => t.plan === 'featured' ? 'featured' : t.plan === 'starter' ? 'starter' : 'standard';
  const toolsById = Object.fromEntries(tools.map(t => [t.id, {
    nom: t.name, name: t.name, description: t.description || '',
    url: `/tools/${planFolder(t)}/${t.langue || 'fr'}/${slugify(t.name)}/`,
  }]));
  let faqChanged = false;
  for (const faq of faqPublished) {
    const slug = slugify(faq.slug);
    if (!slug) continue;
    for (const lang of ['fr', 'en', 'es']) {
      // Pas de traduction, pas de page (même règle que les fiches outils).
      if (!faqLangueDisponible(faq, lang)) continue;
      const folder = path.join('pages', slug, lang);
      const output = path.join(folder, 'index.html');
      const plusLoin = faqPublished
        .filter(f => f.id !== faq.id)
        .map(f => { const tx = faqTextes(f, lang); return tx && tx.questions && tx.questions[0] ? { question: tx.questions[0].question, slug: slugify(f.slug) } : null; })
        .filter(Boolean);
      const html = generateFAQPage({ ...faq, slug }, { lang, toolsById, pagesBySlug, plusLoin, navHTML, footerHTML, favicon: FAVICON });
      if (!html) continue;
      const hash = crypto.createHash('sha256').update(html).digest('hex');
      const key = `${faq.id}:${lang}`;
      newState.faq[key] = { hash, path: folder };
      validFaqPaths.add(folder);
      if (state.faq?.[key]?.hash !== hash || !fs.existsSync(output)) {
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(output, reecrireAnciensDomaines(html), 'utf8');
        faqChanged = true;
        console.log(`  ✓ FAQ ${slug} (${lang}) générée`);
      }
    }
  }
  // Redirection de /pages/<slug>/ vers /pages/<slug>/fr/ (si une version FR existe)
  for (const faq of faqPublished) {
    const slugR = slugify(faq.slug);
    if (!slugR || !faqLangueDisponible(faq, 'fr')) continue;
    const dossier = path.join('pages', slugR);
    const fichier = path.join(dossier, 'index.html');
    const contenu = faqRedirectHTML(slugR);
    validFaqPaths.add(dossier);
    if (!fs.existsSync(fichier) || fs.readFileSync(fichier, 'utf8') !== contenu) {
      fs.mkdirSync(dossier, { recursive: true });
      fs.writeFileSync(fichier, contenu, 'utf8');
      faqChanged = true;
    }
  }

  // Nettoyage limité aux chemins précédemment générés par ce module FAQ.
  // Les pages historiques/manuelles présentes dans /pages ne sont jamais supprimées.
  let removedFaq = 0;
  const oldFaqPaths = new Set(Object.values(state.faq || {}).map(x => x && x.path).filter(Boolean));
  for (const oldPath of oldFaqPaths) {
    if (!validFaqPaths.has(oldPath) && fs.existsSync(oldPath) && path.resolve(oldPath).startsWith(path.resolve('pages') + path.sep) && /^pages[\\/][^\\/]+(?:[\\/](?:fr|en|es))?$/.test(oldPath)) {
      fs.rmSync(oldPath, {recursive:true, force:true});
      removedFaq++;
      const parent = path.dirname(oldPath);
      if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) fs.rmSync(parent,{recursive:true,force:true});
    }
  }
  // ─── HUB FAQ : trilingue (FR /faq/, EN /faq/en/, ES /faq/es/), 20 catégories par page ───
  // Source Firebase : « faq_categories » (nom, description, ordre par langue) et « categorie_hub » des pages.
  // Une catégorie n'apparaît dans une langue que si elle a un nom dans cette langue et au moins une page traduite.
  // Une question n'apparaît dans une langue que si sa page est traduite dans cette langue.
  const faqHubPath = path.join('faq', 'index.html');
  const HUB_LANGUES = ['fr', 'en', 'es'];
  // Les libellés du hub (i18n.js) font partie de l'empreinte : une mise à jour des textes régénère le hub.
  const hubLibelles = ['faq.hubTitle', 'faq.hubEyebrow', 'faq.hubLead', 'faq.hubSection', 'faq.hubSectionLead', 'faq.hubPrev', 'faq.hubNext', 'faq.hubPage', 'faq.hubEmpty']
    .map(k => HUB_LANGUES.map(l => tUI(k, l)));
  const faqHubHash = hashFaqDoc({ faqs: faqPublished, categories: faqCategories, libelles: hubLibelles, version: 2 });
  const HUB_PAR_PAGE = 20;
  const hubRacine = lang => (lang === 'fr' ? '/faq' : `/faq/${lang}`);
  const hubDossier = (lang, p) => path.join(...(lang === 'fr' ? ['faq'] : ['faq', lang]), ...(p > 1 ? ['page', String(p)] : []));
  const hubUrl = (lang, p) => `${hubRacine(lang)}${p > 1 ? `/page/${p}` : ''}/`;
  const nomCat = (c, lang) => (lang === 'fr' ? c.nom : c[`nom_${lang}`]) || '';
  const descCat = (c, lang) => (lang === 'fr' ? c.description_fr : c[`description_${lang}`]) || '';
  const pagesCat = (c, lang) => faqPublished.filter(f => f.categorie_hub === c.id && faqLangueDisponible(f, lang));
  const titrePage = (f, lang) => (faqTextes(f, lang) || {}).titre || f.titre || f.slug;
  const lienPage = (f, lang) => `/pages/${slugify(f.slug)}/${lang}/`;
  const cartesHub = lang => faqCategories.filter(c => nomCat(c, lang) && pagesCat(c, lang).length)
    .map(c => ({ c, pages: pagesCat(c, lang) }));
  const carteHub = (c, pages, lang, numero) => `<article class="faq-category"><div class="faq-category-top"><span class="faq-number">${String(numero).padStart(2, '0')}</span></div><h3>${escHtml(nomCat(c, lang))}</h3>${descCat(c, lang) ? `<p>${escHtml(descCat(c, lang))}</p>` : ''}<ul class="faq-question-list">${pages.map(f => `<li><a href="${lienPage(f, lang)}">${escHtml(titrePage(f, lang))}</a></li>`).join('')}</ul></article>`;
  const pagination = (lang, p, total) => {
    if (total <= 1) return '';
    const liens = Array.from({ length: total }, (_, i) => i + 1).map(n => n === p ? `<span aria-current="page">${n}</span>` : `<a href="${hubUrl(lang, n)}">${n}</a>`).join(' ');
    return `<nav class="faq-pager" aria-label="${escHtml(tUI('faq.hubPage', lang))}">${p > 1 ? `<a href="${hubUrl(lang, p - 1)}">← ${escHtml(tUI('faq.hubPrev', lang))}</a>` : ''} ${liens} ${p < total ? `<a href="${hubUrl(lang, p + 1)}">${escHtml(tUI('faq.hubNext', lang))} →</a>` : ''}</nav>`;
  };
  const jsonLdHub = (lang, items) => {
    const ld = { '@context': 'https://schema.org', '@type': 'CollectionPage', name: tUI('faq.hubTitle', lang), inLanguage: lang, url: `${SITE_ORIGIN}${hubUrl(lang, 1)}`,
      mainEntity: { '@type': 'ItemList', itemListElement: items.map((f, i) => ({ '@type': 'ListItem', position: i + 1, url: `${SITE_ORIGIN}${lienPage(f, lang)}`, name: titrePage(f, lang) })) } };
    return `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`;
  };
  const alternatesHub = HUB_LANGUES.map(l => `<link rel="alternate" hreflang="${l}" href="${SITE_ORIGIN}${hubUrl(l, 1)}">`).join('') + `<link rel="alternate" hreflang="x-default" href="${SITE_ORIGIN}${hubUrl('fr', 1)}">`;
  const coquilleHub = (lang, p, total, corps, items) => `<!DOCTYPE html><html lang="${lang}" data-static-lang="${lang}"><head><script src="/js/theme.js"></script><script>window.onLangueChange=function(code){var r={fr:"/faq/",en:"/faq/en/",es:"/faq/es/"};if(r[code]&&location.pathname.indexOf(r[code])!==0)location.href=r[code];};</script><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escHtml(tUI('faq.hubTitle', lang))} — Albexia${p > 1 ? ` (${p})` : ''}</title><meta name="description" content="${escHtml(tUI('faq.hubLead', lang))}"><link rel="canonical" href="${SITE_ORIGIN}${hubUrl(lang, p)}">${alternatesHub}<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/themes.css"><link rel="stylesheet" href="/css/footer.css"><link rel="stylesheet" href="/css/faq-hub.css">${jsonLdHub(lang, items)}</head><body>${navHTML(lang)}${corps}${footerHTML(lang)}<script src="/js/i18n.js"></script><script src="/js/header.js" defer></script><script src="/js/footer.js" defer></script></body></html>`;
  if (faqChanged || removedFaq || state.faqHubHash !== faqHubHash || !fs.existsSync(faqHubPath)) {
    // Nettoyage : anciens dossiers du hub (pages de catégorie supprimées, anciens paliers de pagination)
    if (fs.existsSync('faq')) {
      for (const entree of fs.readdirSync('faq')) {
        if (entree === 'en' || entree === 'es') continue;
        const chemin = path.join('faq', entree);
        if (fs.statSync(chemin).isDirectory()) fs.rmSync(chemin, { recursive: true, force: true });
      }
      for (const l of ['en', 'es']) { const pg = path.join('faq', l, 'page'); if (fs.existsSync(pg)) fs.rmSync(pg, { recursive: true, force: true }); }
    }
    for (const lang of HUB_LANGUES) {
      const cartes = cartesHub(lang);
      const total = Math.max(1, Math.ceil(cartes.length / HUB_PAR_PAGE));
      for (let p = 1; p <= total; p++) {
        const tranche = cartes.slice((p - 1) * HUB_PAR_PAGE, p * HUB_PAR_PAGE);
        const items = tranche.flatMap(x => x.pages);
        const contenu = tranche.length
          ? tranche.map((x, i) => carteHub(x.c, x.pages, lang, (p - 1) * HUB_PAR_PAGE + i + 1)).join('')
          : `<p>${escHtml(tUI('faq.hubEmpty', lang))}</p>`;
        const corps = `<main class="faq-hub container"><header class="faq-hero"><div class="faq-hero-copy"><p class="faq-eyebrow">ALBEXIA · ${escHtml(tUI('faq.hubEyebrow', lang))}</p><h1>${escHtml(tUI('faq.hubTitle', lang))} <span>Albexia</span></h1><p class="faq-lead">${escHtml(tUI('faq.hubLead', lang))}</p></div></header><section class="faq-section"><div class="faq-section-heading"><div><h2>${escHtml(tUI('faq.hubSection', lang))}</h2></div><p>${escHtml(tUI('faq.hubSectionLead', lang))}</p></div><div class="faq-categories">${contenu}</div>${pagination(lang, p, total)}</section></main>`;
        const dossier = hubDossier(lang, p);
        fs.mkdirSync(dossier, { recursive: true });
        fs.writeFileSync(path.join(dossier, 'index.html'), coquilleHub(lang, p, total, corps, items), 'utf8');
      }
    }
    newState.faqHubHash = faqHubHash;
    console.log(`✓ Hub FAQ régénéré : ${HUB_LANGUES.map(l => `${l} ${cartesHub(l).length} catégorie(s)`).join(', ')}.`);
  } else newState.faqHubHash = faqHubHash;

  // ─── PAGES CATÉGORIE (une par langue avec du contenu réel) ───
  // Regénérées à chaque run à partir de `tools` (tous les documents bruts,
  // toutes langues confondues — pas `toolsUniques`, qui a dédupliqué à un
  // seul document par outil et perdrait les variantes EN/ES nécessaires ici).
  console.log(`\n📂 Génération des pages catégorie...`);
  // Libellés FR/EN/ES saisis dans l'admin (collection « categories »).
  const categoriesSnap = await db.collection('categories').get();
  const libellesCategories = {};
  for (const d of categoriesSnap.docs) {
    const c = d.data();
    if (!c.nom) continue;
    // Nom canonique : « marketing » (Firestore) → « Rédaction et marketing » (page), avec sa description.
    const nomCanon = canonicalCategory(c.nom);
    libellesCategories[slugify(nomCanon)] = {
      // guide_xx / faq_xx : saisis dans l'admin. Vides = bloc éditorial non affiché.
      fr: { name: nomCanon, desc: c.description_fr || '', metaTitle: c.meta_title_fr || '', metaDesc: c.meta_desc_fr || '', guide: parseGuideCategorie(c.guide_fr_texte), faq: parseFaqCategorie(c.faq_fr_texte), niches: parseNichesCategorie(c.niches_fr_texte) },
      en: { name: c.nom_en || '', desc: c.description_en || '', metaTitle: c.meta_title_en || '', metaDesc: c.meta_desc_en || '', slug: c.slug_en || '', guide: parseGuideCategorie(c.guide_en_texte), faq: parseFaqCategorie(c.faq_en_texte), niches: parseNichesCategorie(c.niches_en_texte) },
      es: { name: c.nom_es || '', desc: c.description_es || '', metaTitle: c.meta_title_es || '', metaDesc: c.meta_desc_es || '', slug: c.slug_es || '', guide: parseGuideCategorie(c.guide_es_texte), faq: parseFaqCategorie(c.faq_es_texte), niches: parseNichesCategorie(c.niches_es_texte) },
    };
  }
  const hubSnap = await db.collection('config').doc('categories_hub').get();
  const hubSeo = hubSnap.exists ? hubSnap.data() : {};
  const catResult = genererPagesCategories(tools, {
    navHTML, footerHTML, seoHeadTags, sharedJS, R, SITE_ORIGIN, slugify, escHtml,
    libellesFirestore: libellesCategories, hubSeo,
  });
  console.log(`✅ Catégories — ${catResult.genere} page(s) générée(s) sur ${catResult.langues} langue(s)${catResult.redirections ? `, ${catResult.redirections} redirection(s) d'anciennes URLs` : ''}.`);
  console.log(`  categorie/{langue}/{slug}/`);

  // ─── SAUVEGARDE DE L'ÉTAT DE GÉNÉRATION ───
  // newState ne contient que les docs actuellement en base : un doc supprimé
  // de Firestore disparaît automatiquement de l'état au prochain run.
  // llms.txt (français) : outils, articles, comparatifs et glossaire publiés — même lecture que ci-dessus
  fs.writeFileSync(path.join(__dirname, 'llms.txt'), genererLlmsTxt(tools, SITE_ORIGIN, {
    articles: articlesSnap.docs.map(d => ({ id: d.id, ...d.data() })),
    comparaisons,
    glossaire: termesGlossaire,
  }) + '\n', 'utf8');
  console.log('✓ llms.txt écrit');

  // Index de recherche : réutilise les documents déjà lus (aucune lecture Firestore en plus)
  try {
    const galerieDocs = (await db.collection('galerie').get()).docs.map(d => d.data());
    require('./build-search-index').buildSearchIndex({
      outils: snap.docs.map(d => ({ id: d.id, ...d.data() })),
      articles: articlesSnap.docs.map(d => d.data()),
      glossaire: termesGlossaire,
      comparaisons,
      galerie: galerieDocs,
    });
  } catch (e) {
    console.error('[Albexia] Index de recherche non généré :', e.message);
  }

  // Liste des pages réellement présentes dans le dépôt (outils + catégories + hubs catégorie).
  // Écrite en fin de run, après toutes les pages ; committée avec elles, donc elle suit le déploiement.
  const pagesPresentes = [];
  const scan = (dir, prefixe) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) scan(path.join(dir, e.name), `${prefixe}${e.name}/`);
    }
    if (fs.existsSync(path.join(dir, 'index.html'))) pagesPresentes.push(prefixe);
  };
  for (const plan of ['featured', 'starter', 'standard']) scan(path.join('tools', plan), `/tools/${plan}/`);
  scan('categorie', '/categorie/');
  fs.mkdirSync('data', { recursive: true });
  fs.writeFileSync(path.join('data', 'pages-publiees.json'),
    JSON.stringify({ pages: [...new Set(pagesPresentes)].sort() }, null, 2) + '\n', 'utf8');
  console.log(`✓ data/pages-publiees.json — ${pagesPresentes.length} page(s) présente(s).`);

  saveState(newState);
  console.log(`\n💾 État de génération sauvegardé dans ${STATE_PATH} (à committer avec le reste).`);
}

main().catch(err => { console.error('❌ Erreur:', err); process.exit(1); });
