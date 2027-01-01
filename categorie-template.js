// ═══════════════════════════════════════════════════════════
// categorie-template.js
// Genere les pages categorie statiques, une par langue :
//   /categorie/{langue}/{slug}/index.html
// (meme schema que /tools/{plan}/{langue}/{slug}/ et /articles/{langue}/{slug}/)
//
// N'a AUCUNE logique dupliquee de nav/footer/SEO — tout est injecte
// depuis gen-fiches.js (navHTML, footerHTML, seoHeadTags, R, SITE_ORIGIN,
// slugify, escHtml existent deja la-bas et sont la source unique de verite
// pour le rendu commun a toutes les pages du site).
//
// Usage prevu depuis gen-fiches.js, dans main() :
//
//   const { genererPagesCategories } = require('./categorie-template.js');
//   genererPagesCategories(toolsUniques, {
//     navHTML, footerHTML, seoHeadTags, R, SITE_ORIGIN, slugify, escHtml,
//   });
//
// ═══════════════════════════════════════════════════════════

const fs = require('fs');
const path = require('path');

// ── Nomenclature canonique des catégories ──────────────────────────────────────
// COPIE de CATEGORY_CANONICAL dans js/i18n.js (le navigateur et Node ne partagent pas de
// module) : toute modification doit être faite aux DEUX endroits.
// Clé = slug d'une ancienne ou nouvelle valeur de t.category ; valeur = nom canonique unique.
const CATEGORY_CANONICAL = {
  'audio': "Audio & Musique", 'musique': "Audio & Musique", 'audio-musique': "Audio & Musique",
  'recherche': "Assistants IA et recherche", 'assistants-ia-et-recherche': "Assistants IA et recherche",
  'video': "Vidéo et animation", 'video-et-animation': "Vidéo et animation",
  'image': "Images et design", 'images': "Images et design", 'design': "Images et design",
  'design-3d': "Images et design", 'images-et-design': "Images et design",
  'marketing': "Rédaction et marketing", 'redaction-et-marketing': "Rédaction et marketing",
  'code': "Programmation et création d'applications",
  'programmation-et-creation-d-applications': "Programmation et création d'applications",
  'productivite': "Productivité, études et traduction", 'traduction': "Productivité, études et traduction",
  'education': "Productivité, études et traduction",
  'productivite-etudes-et-traduction': "Productivité, études et traduction",
};
function canonicalCategory(value) {
  if (value == null || value === '') return value;
  return CATEGORY_CANONICAL[slugifyFallback(String(value))] || value;
}

// Icone + couleur d'accent par categorie (cle = valeur canonique de
// t.category en base, toujours en francais quelle que soit la langue
// de la page). '_default' sert de repli pour toute categorie ajoutee
// cote admin sans mise a jour de cette table.
const CATEGORY_META = {
  Juridique:       { icon: '⚖️', color: '#6c63ff' },
  Marketing:       { icon: '📣', color: '#ff6b9d' },
  SEO:             { icon: '🔍', color: '#6c63ff' },
  Contenu:         { icon: '✍️', color: '#00d4aa' },
  Code:            { icon: '💻', color: '#6c63ff' },
  'Design 3D':     { icon: '🧊', color: '#ff6b9d' },
  Automatisation:  { icon: '⚡', color: '#f5a623' },
  Recherche:       { icon: '🧠', color: '#00d4aa' },
  Vidéo:           { icon: '🎬', color: '#ff6b9d' },
  Productivité:    { icon: '🚀', color: '#f5a623' },
  Texte:           { icon: '📝', color: '#6c63ff' },
  Image:           { icon: '🎨', color: '#ff6b9d' },
  Musique:         { icon: '🎵', color: '#00d4aa' },
  Audio:           { icon: '🎧', color: '#00d4aa' },
  'Audio & Musique':                          { icon: '🎧', color: '#00d4aa' },
  'Assistants IA et recherche':               { icon: '🧠', color: '#00d4aa' },
  'Vidéo et animation':                       { icon: '🎬', color: '#ff6b9d' },
  'Images et design':                         { icon: '🎨', color: '#ff6b9d' },
  'Rédaction et marketing':                   { icon: '📣', color: '#ff6b9d' },
  "Programmation et création d'applications": { icon: '💻', color: '#6c63ff' },
  'Productivité, études et traduction':       { icon: '🚀', color: '#f5a623' },
  _default:        { icon: '✨', color: '#6c63ff' },
};


// Noms traduits de TOUTES les catégories (clé = slug de la valeur t.category en base,
// donc insensible à la casse et aux accents). Sert uniquement à l'AFFICHAGE :
// slugs, URLs, regroupements et filtres restent calculés sur la valeur de la base.
// Une catégorie absente de cette table s'affiche telle que stockée (jamais cassée).
const CATEGORY_NAMES = {
  'audio': { en: 'Audio', es: 'Audio' },
  'automatisation': { en: 'Automation', es: 'Automatización' },
  'code': { en: 'Code', es: 'Código' },
  'contenu': { en: 'Content', es: 'Contenido' },
  'crm': { en: 'CRM', es: 'CRM' },
  'design-3d': { en: '3D Design', es: 'Diseño 3D' },
  'developpement': { en: 'Development', es: 'Desarrollo' },
  'donnees': { en: 'Data', es: 'Datos' },
  'e-commerce': { en: 'E-commerce', es: 'E-commerce' },
  'ecriture-creative': { en: 'Creative writing', es: 'Escritura creativa' },
  'education': { en: 'Education', es: 'Educación' },
  'email': { en: 'Email', es: 'Correo electrónico' },
  'juridique': { en: 'Legal', es: 'Legal' },
  'marketing': { en: 'Marketing', es: 'Marketing' },
  'musique': { en: 'Music', es: 'Música' },
  'presentation': { en: 'Presentation', es: 'Presentación' },
  'productivite': { en: 'Productivity', es: 'Productividad' },
  'recherche': { en: 'Research', es: 'Investigación' },
  'sante': { en: 'Health', es: 'Salud' },
  'seo': { en: 'SEO', es: 'SEO' },
  'service-client': { en: 'Customer service', es: 'Atención al cliente' },
  'texte': { en: 'Text', es: 'Texto' },
  'traduction': { en: 'Translation', es: 'Traducción' },
  'vente': { en: 'Sales', es: 'Ventas' },
  'video': { en: 'Video', es: 'Vídeo' },
  'web': { en: 'Web', es: 'Web' },
  'image': { en: 'Image', es: 'Imagen' },
  'audio-musique': { en: 'Audio & Music', es: 'Audio y música' },
  'assistants-ia-et-recherche': { en: 'AI assistants & research', es: 'Asistentes de IA e investigación' },
  'video-et-animation': { en: 'Video & animation', es: 'Vídeo y animación' },
  'images-et-design': { en: 'Images & design', es: 'Imágenes y diseño' },
  'redaction-et-marketing': { en: 'Writing & marketing', es: 'Redacción y marketing' },
  'programmation-et-creation-d-applications': { en: 'Programming & app building', es: 'Programación y creación de aplicaciones' },
  'productivite-etudes-et-traduction': { en: 'Productivity, study & translation', es: 'Productividad, estudios y traducción' },
};

// Nom d'une catégorie dans la langue de la page. FR = valeur de la base, inchangée.
// Ordre : libellé Firestore → CATEGORY_NAMES (slug) → valeur brute.
// Libellés FR/EN/ES saisis dans l'admin (collection « categories »), fournis par gen-fiches.js
// via helpers.libellesFirestore.
let LIBELLES_FIRESTORE = {};

function categoryName(cat, langue) {
  const raw = String(canonicalCategory(cat == null ? '' : cat));
  if (!raw || !langue || langue === 'fr') return raw;
  const saisi = LIBELLES_FIRESTORE[raw] && LIBELLES_FIRESTORE[raw][langue];
  if (saisi && saisi.name) return saisi.name;
  const n = CATEGORY_NAMES[slugifyFallback(raw)];
  return (n && n[langue]) || raw;
}

// Nom + description d'une catégorie dans la langue de la page.
// Source unique : la collection Firestore « categories » (champs nom_en/nom_es,
// description_fr/en/es). Indexée par slug, donc insensible aux apostrophes.
// Si la langue demandée n'est pas renseignée, on affiche le nom français.
function libelleCategorie(nom, langue) {
  const cle = slugifyFallback(nom);
  const saisi = LIBELLES_FIRESTORE[cle] && LIBELLES_FIRESTORE[cle][langue];
  if (saisi && saisi.name) return { name: saisi.name, desc: saisi.desc || '', metaTitle: saisi.metaTitle || '', metaDesc: saisi.metaDesc || '', guide: saisi.guide || null, faq: saisi.faq || null, niches: saisi.niches || null };
  if (langue === 'fr') {
    const fr = LIBELLES_FIRESTORE[cle] && LIBELLES_FIRESTORE[cle].fr;
    return { name: (fr && fr.name) || nom, desc: (fr && fr.desc) || '', metaTitle: (fr && fr.metaTitle) || '', metaDesc: (fr && fr.metaDesc) || '', guide: (fr && fr.guide) || null, faq: (fr && fr.faq) || null, niches: (fr && fr.niches) || null };
  }
  return { name: '', desc: '', metaTitle: '', metaDesc: '' };
}

// Une catégorie n'a une page dans une langue que si son nom y est saisi dans Firestore.
// Sans traduction, pas de page : aucun texte français n'apparaît sur une page EN ou ES.
function categorieTraduite(nom, langue) {
  if (langue === 'fr') return true;
  const s = LIBELLES_FIRESTORE[slugifyFallback(nom)] && LIBELLES_FIRESTORE[slugifyFallback(nom)][langue];
  return !!(s && s.name);
}

// Petites chaines d'interface propres a cette page (hors nav/footer, deja
// geres par navHTML()/footerHTML() de gen-fiches.js).
const UI = {
  category:   { fr: 'CATÉGORIE',              en: 'CATEGORY',              es: 'CATEGORÍA' },
  tools:      { fr: 'outils',                 en: 'tools',                 es: 'herramientas' },
  seeAll:     { fr: 'Voir tous les outils',    en: 'See all',               es: 'Ver todas las herramientas de' },
  share:      { fr: 'Partager',                en: 'Share',                 es: 'Compartir' },
  available:  { fr: 'Outils disponibles',      en: 'Tools available',      es: 'Herramientas disponibles' },
  avgRating:  { fr: 'Note moyenne',            en: 'Average rating',       es: 'Valoración media' },
  popularCats:{ fr: 'Catégories populaires',   en: 'Popular categories',   es: 'Categorías populares' },
  seeAllCats: { fr: 'Voir toutes les catégories →', en: 'See all categories →', es: 'Ver todas las categorías →' },
  autoUpdate: { fr: 'Mise à jour continue',    en: 'Continuously updated', es: 'Actualización continua' },
  search:     { fr: 'Rechercher un outil',     en: 'Search a tool',        es: 'Buscar una herramienta' },
  breadHome:  { fr: '⌂ Accueil',               en: '⌂ Home',               es: '⌂ Inicio' },
  breadCats:  { fr: 'Catégories',              en: 'Categories',           es: 'Categorías' },
  empty:      { fr: 'Aucun outil publié dans cette catégorie pour le moment.', en: 'No tools published in this category yet.', es: 'Aún no hay herramientas publicadas en esta categoría.' },
};
const u = (key, langue) => (UI[key] && (UI[key][langue] || UI[key].fr)) || '';

function slugifyFallback(str) {
  return String(str || '')
    .toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}


// Libellé du prix d'un outil dans la langue de la page (même vocabulaire que les cartes outils).
function libellePrixOutil(price, langue) {
  const L = { fr: { free: 'Gratuit', freemium: 'Freemium', paid: 'Payant' }, en: { free: 'Free', freemium: 'Freemium', paid: 'Paid' }, es: { free: 'Gratis', freemium: 'Freemium', paid: 'De pago' } }[langue] || { free: 'Gratuit', freemium: 'Freemium', paid: 'Payant' };
  const p = String(price || '').toLowerCase();
  const cle = (p === 'free' || p === 'gratuit') ? 'free' : (p === 'paid' || p === 'payant') ? 'paid' : (p === 'freemium') ? 'freemium' : null;
  return cle ? L[cle] : '';
}

// ─── Pages niches issues des blocs de catégorie ───────────────────────────
const NICHE_PAGE_TXT = {
  fr: { guide: 'Guide complet', apercu: 'Aperçu rapide', outils: 'Outils IA', outilsLead: "Découvrez les outils d'intelligence artificielle associés à cette niche et explorez leurs fonctionnalités.",
        faq: 'Questions fréquentes', faqLead: 'Les réponses aux questions essentielles sur cette niche.',
        autres: 'Autres niches similaires', autresLead: "Explorez d'autres niches appartenant à la même catégorie.",
        parent: 'Catégorie parente', parentLead: 'Retrouvez toutes les niches et tous les outils associés à cette grande catégorie.',
        voir: 'Explorer la catégorie →', essayer: "Essayer l'outil ↗", decouvrir: 'Découvrir la niche →', vide: 'Aucune niche similaire disponible pour le moment.', exemples: "Exemples d'outils" },
  en: { guide: 'Full guide', apercu: 'Quick preview', outils: 'AI tools', outilsLead: 'Discover the AI tools linked to this niche and explore their features.',
        faq: 'Frequently asked questions', faqLead: 'Answers to the essential questions about this niche.',
        autres: 'Other similar niches', autresLead: 'Explore other niches in the same category.',
        parent: 'Parent category', parentLead: 'Find all the niches and tools linked to this main category.',
        voir: 'Explore the category →', essayer: 'Try the tool ↗', decouvrir: 'Discover the niche →', vide: 'No similar niche available for now.', exemples: 'Example tools' },
  es: { guide: 'Guía completa', apercu: 'Vista rápida', outils: 'Herramientas de IA', outilsLead: 'Descubre las herramientas de inteligencia artificial vinculadas a este nicho y explora sus funciones.',
        faq: 'Preguntas frecuentes', faqLead: 'Respuestas a las preguntas esenciales sobre este nicho.',
        autres: 'Otros nichos similares', autresLead: 'Explora otros nichos de la misma categoría.',
        parent: 'Categoría principal', parentLead: 'Encuentra todos los nichos y herramientas vinculados a esta gran categoría.',
        voir: 'Explorar la categoría →', essayer: 'Probar la herramienta ↗', decouvrir: 'Descubrir el nicho →', vide: 'No hay nichos similares disponibles por ahora.', exemples: 'Herramientas de ejemplo' },
};

function genererPageNicheCategorie(niche, cat, langue, tousLesOutils, helpers, blocsMemeCategorie, existeFiche) {
  const { navHTML, footerHTML, seoHeadTags, sharedJS, R, SITE_ORIGIN, escHtml, slugify } = helpers;
  const T = NICHE_PAGE_TXT[langue] || NICHE_PAGE_TXT.fr;
  // « Outils : » accepte le nom officiel (« Zendesk AI Agents ») ou le slug (« zendesk-ai-agents »).
  const outilsPages = (niche.outils || []).map(x => { const k = slugify(x); return tousLesOutils.find(t => slugify(t.name) === k); }).filter(Boolean);
  const dossierPlan = t => t.plan === 'featured' ? 'featured' : t.plan === 'starter' ? 'starter' : 'standard';
  const urlFiche = t => { const u = `/tools/${dossierPlan(t)}/${t.langue || 'fr'}/${slugify(t.name)}/`; return existeFiche(u) ? u : null; };
  const catUrl = `/categorie/${langue}/${slugify(cat.name)}/`;
  const libCat = libelleCategorie(cat.name, langue);
  const urlNiche = (slug, l) => l === 'fr' ? `/niches/${slug}/` : `/niches/${l}/${slug}/`;

  const hreflangUrls = { [langue]: `${SITE_ORIGIN}${urlNiche(niche.slug, langue)}` };
  const titreTag = niche.titreSeo || `${niche.titre} — ${libCat.name} | Albexia`;
  // Meta description : ligne « Meta : » du bloc si elle existe, sinon le premier paragraphe coupé à la fin d'un mot.
  const coupeMot = (t, max) => { t = String(t || '').trim(); if (t.length <= max) return t; const c = t.slice(0, max); const e = c.lastIndexOf(' '); return (e > 0 ? c.slice(0, e) : c).replace(/[\s,;:.]+$/, '') + '…'; };
  const descTag = niche.meta || coupeMot(niche.paragraphes[0], 155);
  const { canonicalUrl, hreflangTags } = seoHeadTags(langue, hreflangUrls);

  const likeButtonHTML = slug => {
    const labels = { fr: "J'aime", en: 'Like', es: 'Me gusta' };
    const label = labels[langue] || labels.fr;
    return `<button class="like-btn" type="button" data-slug="${slug}"
      onclick="event.stopPropagation(); event.preventDefault(); window.toggleToolLike(event, this)"
      aria-label="${label}" title="${label}">♡ <span class="like-count">0</span></button>`;
  };

  const cartesOutils = outilsPages.map(t => {
    const fiche = urlFiche(t);
    const lien = t.url || fiche || '#';
    const toolSlug = slugify(t.name);
    const logo = t.favicon
      ? `<img src="${escHtml(t.favicon)}" alt="Logo de ${escHtml(t.name)}" loading="lazy">`
      : `<span class="niche-tool-emoji">${escHtml(t.emoji || '🔧')}</span>`;
    return `
        <article class="niche-tool-card">
          ${likeButtonHTML(toolSlug)}
          <div class="niche-tool-logo">${logo}</div>
          <h3>${escHtml(t.name)}</h3>
          <span class="niche-tool-tag">${fiche ? (T.guide || 'Guide complet') + ' →' : (T.apercu || 'Aperçu rapide')}</span>
          ${libellePrixOutil(t.price, langue) ? `<span class="niche-tool-price">${escHtml(libellePrixOutil(t.price, langue))}</span>` : ''}
          <p class="tool-description">${escHtml(String(t.description || '').slice(0, 220))}</p>
          <a class="tool-link" href="${escHtml(lien)}" target="_blank" rel="noopener noreferrer">${escHtml(T.essayer)}</a>
        </article>`;
  }).join('');

  const faqHTML = (niche.faq || []).map(f => `
        <article class="niche-faq-item">
          <h3>${escHtml(f.question)}</h3>
          <p>${escHtml(f.reponse)}</p>
        </article>`).join('');

  const autres = blocsMemeCategorie.filter(b => b.slug !== niche.slug).map(b => ({
    name: b.titre, description: b.paragraphes[0] || '', url: urlNiche(b.slug, langue),
  }));

  const corps = `
<main class="albexia-niche">
  <div class="niche-container">

    <section class="niche-intro">
      <h2>${escHtml(niche.titre)}</h2>
      ${niche.paragraphes.map(p => `<p>${escHtml(p)}</p>`).join('\n      ')}
    </section>

    <section class="niche-section">
      ${outilsPages.length ? `<div class="niche-section-heading">
        <h2>${escHtml(T.outils)} — ${escHtml(niche.titre)}</h2>
        <p>${escHtml(T.outilsLead)}</p>
      </div>
      <div class="niche-tools-grid">${cartesOutils}
      </div>` : ''}
    </section>

    ${faqHTML ? `<section class="niche-section">
      <div class="niche-section-heading">
        <h2>${escHtml(T.faq)}</h2>
        <p>${escHtml(T.faqLead)}</p>
      </div>
      <div class="niche-faq-list">${faqHTML}
      </div>
    </section>` : ''}

    ${autres.length ? `<section class="niche-section">
      <div class="niche-section-heading">
        <h2>${escHtml(T.autres)}</h2>
        <p>${escHtml(T.autresLead)}</p>
      </div>
      <div class="niche-related-grid" id="nicheRelatedGrid"></div>
      <nav class="niche-pagination" id="nichePagination" aria-label="${escHtml(T.autres)}"></nav>
    </section>
    <script>window.NICHES_SIMILAIRES = ${JSON.stringify(autres).replace(/</g, '\\u003c')};</script>` : ''}

    <section class="niche-section">
      <div class="niche-section-heading">
        <h2>${escHtml(T.parent)}</h2>
        <p>${escHtml(T.parentLead)}</p>
      </div>
      <div class="niche-parent-card">
        <div>
          <h3>${escHtml(libCat.name)}</h3>
          <p>${escHtml(libCat.desc || '')}</p>
        </div>
        <a href="${catUrl}">${escHtml(T.voir)}</a>
      </div>
    </section>

  </div>
</main>`;

  return `<!DOCTYPE html>
<!-- source: bloc-categorie -->
<html lang="${langue}" data-static-lang>
<head>
<meta charset="UTF-8">
<script src="${R}js/theme.js"></script>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(titreTag)}</title>
<meta name="description" content="${escHtml(descTag)}">
<link rel="canonical" href="${canonicalUrl}">
${hreflangTags}
<link href="https://fonts.googleapis.com/css2?family=Syne:wght@700;800&family=DM+Sans:wght@300;400;500;600;700&display=swap" rel="stylesheet">
<link rel="stylesheet" href="${R}css/style.css">
<link rel="stylesheet" href="${R}css/themes.css">
<link rel="stylesheet" href="${R}css/niche-categorie.css">
</head>
<body>
${navHTML(langue)}
${corps}
${footerHTML(langue)}
<script src="${R}js/tool-likes.js"></script>
${sharedJS ? sharedJS() : ''}
<script>
(function () {
  var data = window.NICHES_SIMILAIRES || [];
  var perPage = 6, page = 1;
  var grid = document.getElementById('nicheRelatedGrid'), nav = document.getElementById('nichePagination');
  if (!grid || !nav) return;
  var esc = function (v) { return String(v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c]; }); };
  function rendre() {
    var total = Math.ceil(data.length / perPage);
    if (page > total) page = total;
    grid.innerHTML = data.slice((page - 1) * perPage, page * perPage).map(function (n) {
      return '<a class="niche-related-card" href="' + esc(n.url) + '"><div><h3>' + esc(n.name) + '</h3><p>' + esc(n.description) + '</p></div><span>' + esc(${JSON.stringify(T.decouvrir)}) + '</span></a>';
    }).join('');
    if (total <= 1) { nav.innerHTML = ''; return; }
    var h = '<button type="button" data-page="' + (page - 1) + '"' + (page === 1 ? ' disabled' : '') + '>←</button>';
    for (var i = 1; i <= total; i++) h += '<button type="button" data-page="' + i + '"' + (i === page ? ' class="active"' : '') + '>' + i + '</button>';
    h += '<button type="button" data-page="' + (page + 1) + '"' + (page === total ? ' disabled' : '') + '>→</button>';
    nav.innerHTML = h;
  }
  nav.addEventListener('click', function (e) {
    var b = e.target.closest('button[data-page]'); if (!b || b.disabled) return;
    page = Number(b.dataset.page); rendre();
  });
  rendre();
})();
</script>
</body>
</html>
`;
}

function genererPagesCategories(tousLesOutils, helpers) {
  LIBELLES_FIRESTORE = helpers.libellesFirestore || {};
  const slugify = helpers.slugify || slugifyFallback;
  const outilsActifs = tousLesOutils.filter(t => t.status !== 'offline');

  const parCategorie = new Map(); // categorie -> Map(langue -> [outils])
  for (const t of outilsActifs) {
    const cat = canonicalCategory(t.category);
    if (!cat) continue;
    const langue = t.langue || 'fr';
    if (!parCategorie.has(cat)) parCategorie.set(cat, new Map());
    const parLangue = parCategorie.get(cat);
    if (!parLangue.has(langue)) parLangue.set(langue, []);
    parLangue.get(langue).push(t);
  }

  // Slug + URLs de TOUTES les catégories, par langue — nécessaire pour la
  // section "Catégories populaires" (exclut la catégorie courante) et pour
  // la page hub /categorie/{langue}/.
  const slugParCat = new Map([...parCategorie.keys()].map(cat => [cat, slugify(cat)]));
  const slugL = (cat, langue) => {
    if (langue === 'fr') return slugify(cat);
    const s = LIBELLES_FIRESTORE[slugifyFallback(cat)] && LIBELLES_FIRESTORE[slugifyFallback(cat)][langue];
    if (!s || !s.name) return slugify(cat);
    return s.slug ? slugify(s.slug) : slugify(s.name);
  };
  const parLangueGlobal = new Map(); // langue -> [{ name, slug, count }]
  // ── Pages niches issues des blocs saisis dans chaque catégorie ──
  {
    const fs = require('fs'); const path = require('path');
    const existeFiche = u => fs.existsSync(path.join(...u.split('/').filter(Boolean), 'index.html'));
    let nichesEcrites = 0;
    for (const [cat] of parCategorie) {
      for (const lg of ['fr', 'en', 'es']) {
        const li = libelleCategorie(cat, lg);
        const blocs = Array.isArray(li.niches) ? li.niches : [];
        for (const n of blocs) {
          const html = genererPageNicheCategorie(n, { name: cat }, lg, tousLesOutils, helpers, blocs, existeFiche);
          const dossier = lg === 'fr' ? path.join('niches', n.slug) : path.join('niches', lg, n.slug);
          const fichier = path.join(dossier, 'index.html');
          // Ne jamais écraser une niche déjà publiée qui n'a pas été créée depuis un bloc de catégorie.
          if (fs.existsSync(fichier) && !fs.readFileSync(fichier, 'utf8').includes('<!-- source: bloc-categorie -->')) {
            console.log(`  ⚠️  niche existante conservée (non écrasée) : ${dossier}`);
            continue;
          }
          fs.mkdirSync(dossier, { recursive: true });
          fs.writeFileSync(fichier, html, 'utf8');
          nichesEcrites++;
        }
      }
    }
    // Supprimer les pages issues d'un bloc retiré de l'admin (marqueur source: bloc-categorie).
    const attendues = new Set(); 
    for (const [cat] of parCategorie) for (const lg of ['fr','en','es']) for (const n of (libelleCategorie(cat, lg).niches || [])) attendues.add(path.resolve(lg === 'fr' ? path.join('niches', n.slug) : path.join('niches', lg, n.slug)));
    const racines = ['niches', path.join('niches','en'), path.join('niches','es')];
    for (const r of racines) {
      if (!fs.existsSync(r)) continue;
      for (const e of fs.readdirSync(r, { withFileTypes: true })) {
        if (!e.isDirectory() || ['en','es'].includes(e.name) && r === 'niches') continue;
        const d = path.join(r, e.name);
        const f = path.join(d, 'index.html');
        if (!fs.existsSync(f)) continue;
        if (fs.readFileSync(f, 'utf8').includes('<!-- source: bloc-categorie -->') && !attendues.has(path.resolve(d))) {
          fs.rmSync(d, { recursive: true, force: true });
        }
      }
    }
    console.log(`  niches de catégorie écrites : ${nichesEcrites}`);
  }
  for (const [cat, parLangue] of parCategorie) {
    for (const [langue, outils] of parLangue) {
      if (!categorieTraduite(cat, langue)) continue;
      if (!parLangueGlobal.has(langue)) parLangueGlobal.set(langue, []);
      const notesCat = outils.map(t => (typeof t.note === 'number' ? t.note : (typeof t.rating === 'number' ? t.rating : null))).filter(n => n !== null);
      const noteMoyenneCat = notesCat.length ? notesCat.reduce((a, b) => a + b, 0) / notesCat.length : null;
      parLangueGlobal.get(langue).push({ name: cat, slug: slugL(cat, langue), count: outils.length, noteMoyenne: noteMoyenneCat });
    }
  }

  let genere = 0;
  const languesGenerees = new Set();

  for (const [cat, parLangue] of parCategorie) {
    const languesDisponibles = [...parLangue.keys()].filter(l => categorieTraduite(cat, l));
    if (!languesDisponibles.length) continue;

    const langueUrls = {};
    for (const langue of languesDisponibles) {
      langueUrls[langue] = `${helpers.SITE_ORIGIN}/categorie/${langue}/${slugL(cat, langue)}/`;
    }

    for (const langue of languesDisponibles) {
      const autresCategories = (parLangueGlobal.get(langue) || []).filter(c => c.name !== cat);
      const hubUrl = `/categorie/${langue}/`;
      const html = genererPageCategorie(
        { name: cat, slug: slugL(cat, langue) },
        parLangue.get(langue),
        { langue, langueUrls, autresCategories, hubUrl, helpers }
      );
      const dir = path.join('categorie', langue, slugL(cat, langue));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.html'), html, 'utf8');
      genere++;
      languesGenerees.add(langue);
    }
  }

  // Page hub /categorie/{langue}/ — une par langue ayant au moins 1 catégorie.
  let hubsGeneres = 0;
  for (const [langue, categories] of parLangueGlobal) {
    const html = genererPageHub(langue, categories, helpers);
    const dir = path.join('categorie', langue);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), html, 'utf8');
    hubsGeneres++;
  }

  // Redirections : ancien slug EN/ES (slugify du nom FR) remplacé par un slug saisi, sans page vivante à cette adresse.
  let redirectionsLangue = 0;
  const vivantsParLangue = new Map();
  for (const [cat, parLangue] of parCategorie) {
    for (const langue of [...parLangue.keys()].filter(l => categorieTraduite(cat, l))) {
      if (!vivantsParLangue.has(langue)) vivantsParLangue.set(langue, new Set());
      vivantsParLangue.get(langue).add(slugL(cat, langue));
    }
  }
  for (const [cat, parLangue] of parCategorie) {
    for (const langue of [...parLangue.keys()].filter(l => l !== 'fr' && categorieTraduite(cat, l))) {
      const ancien = slugify(cat);
      const nouveau = slugL(cat, langue);
      if (ancien === nouveau || vivantsParLangue.get(langue).has(ancien)) continue;
      const url = `${helpers.SITE_ORIGIN}/categorie/${langue}/${nouveau}/`;
      const html = `<!DOCTYPE html>\n<html lang="${langue}"><head><meta charset="UTF-8"><title>${helpers.escHtml(categoryName(cat, langue))}</title>\n<link rel="canonical" href="${url}"><meta http-equiv="refresh" content="0;url=${url}"><meta name="robots" content="noindex,follow">\n<script>location.replace(${JSON.stringify(url)})</script></head>\n<body><a href="${url}">${helpers.escHtml(url)}</a></body></html>`;
      const dir = path.join('categorie', langue, ancien);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.html'), html, 'utf8');
      redirectionsLangue++;
    }
  }

  // Redirections : anciennes URLs de catégories fusionnées (/categorie/{langue}/audio/ → /audio-musique/)
  // pour ne perdre ni les liens ni le référencement. Jamais écrites si l'ancien slug est encore une
  // vraie catégorie vivante.
  let redirections = 0;
  const slugsVivants = new Set(slugParCat.values());
  for (const [ancienSlug, canon] of Object.entries(CATEGORY_CANONICAL)) {
    const nouveauSlug = slugify(canon);
    if (ancienSlug === nouveauSlug || slugsVivants.has(ancienSlug)) continue;
    const parLangue = parCategorie.get(canon);
    if (!parLangue) continue;
    for (const langue of [...parLangue.keys()].filter(l => categorieTraduite(canon, l))) {
      const url = `${helpers.SITE_ORIGIN}/categorie/${langue}/${nouveauSlug}/`;
      const html = `<!DOCTYPE html>
<html lang="${langue}"><head><meta charset="UTF-8"><title>${helpers.escHtml(categoryName(canon, langue))}</title>
<link rel="canonical" href="${url}"><meta http-equiv="refresh" content="0;url=${url}"><meta name="robots" content="noindex,follow">
<script>location.replace(${JSON.stringify(url)})</script></head>
<body><a href="${url}">${helpers.escHtml(url)}</a></body></html>`;
      const dir = path.join('categorie', langue, ancienSlug);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.html'), html, 'utf8');
      redirections++;
    }
  }

  return { genere, langues: languesGenerees.size, hubs: hubsGeneres, redirections: redirections + redirectionsLangue };
}

// ─── Bloc éditorial de catégorie (guide + FAQ), saisi dans l'admin ───
// Affiché SEULEMENT si le champ est rempli : sinon rien n'est écrit.
// guide = { titre, intro, sections: [{ titre, texte }] }  (4 sections max)
// faq   = [{ question, reponse }]                          (5 questions max)
const BLOC_TXT = {
  fr: { label: 'Guide thématique', faq: 'FAQ', faqTitre: 'Questions fréquentes', voir: 'Consulter les questions fréquentes ↓', signature: 'Guide thématique Albexia' },
  en: { label: 'Thematic guide', faq: 'FAQ', faqTitre: 'Frequently asked questions', voir: 'See the frequently asked questions ↓', signature: 'Albexia thematic guide' },
  es: { label: 'Guía temática', faq: 'FAQ', faqTitre: 'Preguntas frecuentes', voir: 'Ver las preguntas frecuentes ↓', signature: 'Guía temática de Albexia' },
};
// Une ligne vide dans le texte saisi = nouveau paragraphe. Les retours simples restent dans le même paragraphe.
function paragraphesHTML(texte, escHtml) {
  return String(texte || '')
    .split(/\n\s*\n/)
    .map(p => p.replace(/\s*\n\s*/g, ' ').trim())
    .filter(Boolean)
    .map(p => `<p>${escHtml(p)}</p>`)
    .join('');
}

// ─── Section « Explorez l'écosystème IA par besoin : [catégorie] » (niches saisies dans l'admin Catégories) ───
const NICHES_TXT = {
  fr: { titre: "Explorez l'écosystème IA par besoin :", exemples: "Exemples d'outils", decouvrir: 'Découvrir cette niche' },
  en: { titre: 'Explore the AI ecosystem by need:', exemples: 'Example tools', decouvrir: 'Discover this niche' },
  es: { titre: 'Explora el ecosistema de IA por necesidad:', exemples: 'Herramientas de ejemplo', decouvrir: 'Descubrir este nicho' },
};
// Lien vers la page niche seulement si elle existe sur le disque (sinon la niche n'est pas affichée).
function urlNicheSiExiste(slug, langue) {
  const fs = require('fs'); const path = require('path');
  const dossier = langue === 'fr' ? path.join('niches', slug) : path.join('niches', langue, slug);
  if (!fs.existsSync(path.join(dossier, 'index.html'))) return null;
  return langue === 'fr' ? `/niches/${slug}/` : `/niches/${langue}/${slug}/`;
}
function blocNichesCategorie(cat, li, langue, escHtml) {
  const T = NICHES_TXT[langue] || NICHES_TXT.fr;
  const liste = Array.isArray(li && li.niches) ? li.niches : [];
  const cartes = liste
    .map(n => ({ n, url: urlNicheSiExiste(n.slug, langue) }))
    .filter(x => x.url);
  if (!cartes.length) return '';
  return `
    <section class="category-niches"><div class="niches-container">
      <header class="niches-header"><h2>${escHtml(T.titre)} <span>${escHtml(li.name || cat.name)}</span></h2></header>
      <div class="niches-list">${cartes.map((x, i) => `
        <article class="niche-item">
          <div class="niche-number">${String(i + 1).padStart(2, '0')}</div>
          <div class="niche-content">
            ${x.n.compte ? `<span class="niche-count">${escHtml(x.n.compte)}</span>` : ''}
            <h3>${escHtml(x.n.titre)}</h3>
            ${x.n.description ? `<p>${escHtml(x.n.description)}</p>` : ''}
            ${x.n.exemples ? `<div class="niche-examples"><strong>${escHtml(T.exemples)}</strong><span>${escHtml(x.n.exemples)}</span></div>` : ''}
            <a href="${x.url}">${escHtml(T.decouvrir)} <span>↗</span></a>
          </div>
        </article>`).join('')}
      </div>
    </div></section>`;
}

function blocEditorialCategorie(li, langue, escHtml) {
  const T = BLOC_TXT[langue] || BLOC_TXT.fr;
  const g = li && li.guide;
  const guideOk = g && g.titre && Array.isArray(g.sections) && g.sections.some(x => x && x.titre && x.texte);
  const sections = guideOk ? g.sections.filter(x => x && x.titre && x.texte).slice(0, 4) : [];
  const faqItems = Array.isArray(li && li.faq) ? li.faq.filter(x => x && x.question && x.reponse).slice(0, 5) : [];
  if (!(guideOk && sections.length) && !faqItems.length) return '';

  const guideHTML = (guideOk && sections.length) ? `
    <article class="acc-guide">
      <h2>${escHtml(g.titre)}</h2>
      ${g.intro ? `<div class="acc-introduction">${paragraphesHTML(g.intro, escHtml)}</div>` : ''}
      ${sections.map(x => `<section><h3>${escHtml(x.titre)}</h3>${paragraphesHTML(x.texte, escHtml)}</section>`).join('')}
      <div class="acc-guide-meta">
        <span>${escHtml(T.signature)}</span>
        ${faqItems.length ? `<a href="#faq-categorie">${escHtml(T.voir)}</a>` : ''}
      </div>
    </article>` : '';

  const faqHTML = faqItems.length ? `
    <section class="acc-faq" id="faq-categorie">
      <div class="acc-faq-heading">
        <h2>${escHtml(T.faqTitre)}</h2>
      </div>
      <div class="acc-faq-list">
        ${faqItems.map(x => `<details class="acc-faq-item"><summary><span>${escHtml(x.question)}</span><span class="acc-faq-toggle"></span></summary><div class="acc-faq-answer">${paragraphesHTML(x.reponse, escHtml)}</div></details>`).join('')}
      </div>
    </section>` : '';

  return `
    <div class="albexia-category-content"><div class="acc-editorial">${guideHTML}${faqHTML}</div></div>`;
}

function genererPageCategorie(cat, tools, opts = {}) {
  const { navHTML, footerHTML, seoHeadTags, sharedJS, R, SITE_ORIGIN, escHtml } = opts.helpers;
  const langue = opts.langue || 'fr';
  const langueUrls = opts.langueUrls || { [langue]: `${SITE_ORIGIN}/categorie/${langue}/${cat.slug}/` };
  const autresCategories = opts.autresCategories || [];
  const hubUrl = opts.hubUrl || `${R}categorie/${langue}/`;

  const meta = CATEGORY_META[cat.name] || CATEGORY_META._default;
  const i18n = libelleCategorie(cat.name, langue);
  const icon  = cat.icon  || meta.icon;
  const color = cat.color || meta.color;
  const name  = i18n.name;
  const description = i18n.desc;

  const count = tools.length;
  // Vraie moyenne (champ t.note déjà en base, utilisé partout ailleurs dans
  // gen-fiches.js) — pas de "2.5K+ utilisateurs" inventé, cette donnée
  // n'existe nulle part dans le système.
  const notes = tools.map(t => (typeof t.note === 'number' ? t.note : (typeof t.rating === 'number' ? t.rating : null))).filter(n => n !== null);
  const noteMoyenne = notes.length ? notes.reduce((a, b) => a + b, 0) / notes.length : 0;

  const APERCU_SSR = 12;
  const cartesInitiales = tools.slice(0, APERCU_SSR).map(t => buildToolCardSSR(t, langue)).join('\n');
  const toolsJson = JSON.stringify(tools).replace(/</g, '\\u003c');

  // Titre et meta description saisis dans l'admin (section Catégories). Repli sur le gabarit si vides.
  const title = i18n.metaTitle || `${name} — ${count} ${u('tools', langue)} IA | Albexia`;
  const metaDesc = i18n.metaDesc || (description.length > 155 ? description.slice(0, 152) + '…' : description);

  const { canonicalUrl, hreflangTags, ogLocale, ogLocaleAlternates } = seoHeadTags(langue, langueUrls);

  return `<!DOCTYPE html>
<html lang="${langue}" data-static-lang>
<head>
<meta charset="UTF-8">
  <script src="${R}js/theme.js"></script>
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escHtml(title)}</title>
<meta name="description" content="${escHtml(metaDesc)}">
<meta name="robots" content="index, follow">
<link rel="canonical" href="${canonicalUrl}">
${hreflangTags}
<meta property="og:title" content="${escHtml(title)}">
<meta property="og:description" content="${escHtml(metaDesc)}">
<meta property="og:type" content="website">
<meta property="og:url" content="${canonicalUrl}">
<meta property="og:locale" content="${ogLocale}">
${ogLocaleAlternates}
<link rel="stylesheet" href="${R}css/style.css">
<link rel="stylesheet" href="${R}css/categorie.css">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Syne:wght@700;800&family=DM+Sans:wght@300;400;500;600;700&display=swap" rel="stylesheet">
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "CollectionPage",
  "name": ${JSON.stringify(title)},
  "description": ${JSON.stringify(metaDesc)},
  "breadcrumb": {
    "@type": "BreadcrumbList",
    "itemListElement": [
      { "@type": "ListItem", "position": 1, "name": ${JSON.stringify(u('breadHome', langue).replace('⌂ ', ''))}, "item": "${SITE_ORIGIN}/" },
      { "@type": "ListItem", "position": 2, "name": ${JSON.stringify(u('breadCats', langue))}, "item": "${SITE_ORIGIN}/#tools" },
      { "@type": "ListItem", "position": 3, "name": ${JSON.stringify(name)} }
    ]
  }
}
</script>
  <link rel="stylesheet" href="${R}css/themes.css">
</head>
<body>

${navHTML(langue)}

<main class="cat-page">
  <div class="container">

    <section class="cat-hero" style="--cat-color:${color}">
      <div class="cat-hero-main">
        <div class="cat-hero-body">
          <span class="cat-hero-badge">${u('category', langue)}</span>
          <h1 class="cat-hero-title">${escHtml(name)}</h1>
          <p class="cat-hero-desc">${escHtml(description)}</p>
        </div>
      </div>
    </section>

    <div class="cat-stats-bar">
      <div class="cat-stat">
        <span class="cat-stat-ico">★</span>
        <div><strong>${count}</strong><span>${u('available', langue)}</span></div>
      </div>
      <div class="cat-stat">
        <span class="cat-stat-ico">✦</span>
        <div><strong>${noteMoyenne.toFixed(1)}</strong><span>${u('avgRating', langue)}</span></div>
      </div>
    </div>

    <div class="search-wrap">
      <span class="search-icon">⌕</span>
      <input class="search-input" id="tool-search" type="text" placeholder="${escHtml(u('search', langue))} ${escHtml(name)}..." autocomplete="off">
    </div>
    <div id="tool-secondary-filters"><!-- genere par app.js --></div>

    <div class="tools-grid" id="tools-grid" data-category="${escHtml(cat.name)}">
${cartesInitiales || `<p class="cat-empty">${u('empty', langue)}</p>`}
    </div>
    <div id="tools-grid-pagination"></div>

    ${genererCategoriesPopulaires(autresCategories, langue, hubUrl)}

    ${blocEditorialCategorie(libelleCategorie(cat.name, langue), langue, escHtml)}

    ${blocNichesCategorie(cat, libelleCategorie(cat.name, langue), langue, escHtml)}

  </div>
</main>

${footerHTML(langue)}
${sharedJS ? sharedJS() : ''}

<script>
  window.CATEGORY_TOOLS = ${toolsJson};
  window.CATEGORY_META  = { name: ${JSON.stringify(cat.name)}, slug: ${JSON.stringify(cat.slug)}, langue: ${JSON.stringify(langue)} };
  function partagerPage() {
    if (navigator.share) {
      navigator.share({ title: document.title, url: window.location.href }).catch(() => {});
    } else {
      navigator.clipboard?.writeText(window.location.href);
      alert('✓');
    }
  }
</script>
<script src="${R}js/i18n.js"></script>
<script src="${R}js/tool-likes.js"></script>
<script src="${R}js/app.js"></script>
</body>
</html>`;
}

// Mini-grille "Catégories populaires" en bas de page — jusqu'à 6 autres
// catégories (celle de la page courante exclue), + lien vers le hub complet.
function genererCategoriesPopulaires(autresCategories, langue, hubUrl) {
  if (!autresCategories.length) return '';
  const top = [...autresCategories].sort((a, b) => b.count - a.count).slice(0, 6);
  const tuiles = top.map(c => {
    const meta = CATEGORY_META[c.name] || CATEGORY_META._default;
    const i18n = libelleCategorie(c.name, langue);
    return `<a class="pop-cat-tile" href="/categorie/${langue}/${c.slug}/">
      <span class="pop-cat-name">${i18n.name}</span>
      <span class="pop-cat-count">${c.count} ${u('tools', langue)}</span>
    </a>`;
  }).join('');

  return `<section class="cat-popular">
    <div class="cat-popular-head">
      <h2>${u('popularCats', langue)}</h2>
      <a href="${hubUrl}" class="cat-popular-all">${u('seeAllCats', langue)}</a>
    </div>
    <div class="cat-popular-grid">${tuiles}</div>
  </section>`;
}

// Page hub /categorie/{langue}/ — liste TOUTES les catégories de cette
// langue. Statique, pas de dépendance à app.js (juste un filtre de
// recherche client très simple, sans framework).
// Tronque à max caractères, coupé à la fin d'un mot, avec « … ».
function tronquerDescription(texte, max) {
  const t = (texte || '').trim();
  if (t.length <= max) return t;
  const coupe = t.slice(0, max);
  const dernierEspace = coupe.lastIndexOf(' ');
  const base = dernierEspace > 0 ? coupe.slice(0, dernierEspace) : coupe;
  return base.replace(/[\s,;:.]+$/, '') + '…';
}

// ─── Textes fixes de la page hub (FR / EN / ES) ───
const HUB_TXT = {
  fr: {
    h1: "Chaque domaine a ses propres possibilités",
    lead: "De la création artistique au développement informatique, de la recherche à la finance, découvrez les domaines dans lesquels l'intelligence artificielle transforme les façons de travailler, de créer et d'imaginer. Explorez les catégories Albexia et trouvez votre prochain outil.",
    ctaCats: "Explorer les catégories ↓", ctaTools: "Voir les outils ↗",
    heroLabel: "Créer, explorer, innover",
    statTools: "Outils référencés", statCats: "Catégories disponibles", statLangs: "Langues de découverte",
    repTitle: "Toutes les catégories",
    repLead: "Parcourez les différents domaines et découvrez les solutions qui correspondent à vos activités.",
    domains: "domaines à explorer", outil: "outil", outils: "outils",
    discTitle: "Continuer la découverte",
    discLead: "Albexia rassemble également des ressources pour apprendre, comparer et découvrir les applications de l'intelligence artificielle.",
    res: [
      ["Tutoriels", "Apprenez à utiliser les outils et découvrez leurs possibilités à travers des guides pratiques.", "/tutoriels/"],
      ["Glossaire IA", "Comprenez les notions, les concepts et le vocabulaire de l'intelligence artificielle.", "/glossaire/"],
      ["Blog Albexia", "Retrouvez des analyses, des découvertes et des comparatifs consacrés à l'IA.", "/blog/"],
    ],
    stepsTitle: "Comment explorer Albexia ?",
    steps: [
      ["Identifiez votre besoin", "Choisissez un domaine correspondant à votre activité ou à votre projet."],
      ["Découvrez les solutions", "Parcourez les fiches détaillées pour comprendre les fonctionnalités et les usages."],
      ["Faites votre choix", "Utilisez les informations et les comparatifs pour mieux orienter votre sélection."],
    ],
    famEyebrow: "Un écosystème en évolution",
    famTitle: "L'intelligence artificielle ouvre de nouveaux horizons",
    famText: "Les outils IA ne répondent pas tous aux mêmes besoins. Certains accompagnent les créateurs, d'autres facilitent le travail des développeurs, des chercheurs ou des entreprises. Organiser ces solutions par domaine permet de mieux comprendre leurs usages et de découvrir des possibilités parfois méconnues.",
    famCta: "Explorer les comparatifs ↗",
    finTitle: "Votre prochaine découverte commence ici",
    finText: "Des centaines de possibilités à découvrir, un univers de solutions à explorer. Trouvez votre prochain outil avec Albexia.",
    finCta: "Explorer tous les outils ↗",
  },
  en: {
    h1: "Every field has its own possibilities",
    lead: "From artistic creation to software development, from research to finance, discover the fields where artificial intelligence changes the way we work, create and imagine. Explore Albexia's categories and find your next tool.",
    ctaCats: "Explore the categories ↓", ctaTools: "See the tools ↗",
    heroLabel: "Create, explore, innovate",
    statTools: "Tools listed", statCats: "Available categories", statLangs: "Discovery languages",
    repTitle: "All categories",
    repLead: "Browse the different fields and discover the solutions that match your activities.",
    domains: "fields to explore", outil: "tool", outils: "tools",
    discTitle: "Keep exploring",
    discLead: "Albexia also offers resources to learn, compare and discover artificial intelligence applications.",
    res: [
      ["Tutorials", "Learn how to use the tools and discover what they can do through practical guides.", "/tutoriels/"],
      ["AI glossary", "Understand the key notions, concepts and vocabulary of artificial intelligence.", "/glossaire/"],
      ["Albexia blog", "Read analyses, discoveries and comparisons about AI.", "/blog/"],
    ],
    stepsTitle: "How to explore Albexia?",
    steps: [
      ["Define your need", "Choose a field that matches your activity or your project."],
      ["Discover the solutions", "Read the detailed pages to understand features and uses."],
      ["Make your choice", "Use the information and comparisons to guide your selection."],
    ],
    famEyebrow: "An evolving ecosystem",
    famTitle: "Artificial intelligence opens new horizons",
    famText: "AI tools do not all meet the same needs. Some support creators, others help developers, researchers or companies. Organising these solutions by field helps you understand their uses and discover possibilities that are sometimes overlooked.",
    famCta: "Explore the comparisons ↗",
    finTitle: "Your next discovery starts here",
    finText: "Hundreds of possibilities to discover, a whole universe of solutions to explore. Find your next tool with Albexia.",
    finCta: "Explore all the tools ↗",
  },
  es: {
    h1: "Cada campo tiene sus propias posibilidades",
    lead: "Desde la creación artística hasta el desarrollo informático, desde la investigación hasta las finanzas, descubre los campos en los que la inteligencia artificial transforma la forma de trabajar, crear e imaginar. Explora las categorías de Albexia y encuentra tu próxima herramienta.",
    ctaCats: "Explorar las categorías ↓", ctaTools: "Ver las herramientas ↗",
    heroLabel: "Crear, explorar, innovar",
    statTools: "Herramientas listadas", statCats: "Categorías disponibles", statLangs: "Idiomas de descubrimiento",
    repTitle: "Todas las categorías",
    repLead: "Recorre los distintos campos y descubre las soluciones que se adaptan a tus actividades.",
    domains: "campos por explorar", outil: "herramienta", outils: "herramientas",
    discTitle: "Sigue descubriendo",
    discLead: "Albexia también reúne recursos para aprender, comparar y descubrir las aplicaciones de la inteligencia artificial.",
    res: [
      ["Tutoriales", "Aprende a usar las herramientas y descubre sus posibilidades con guías prácticas.", "/tutoriels/"],
      ["Glosario IA", "Comprende las nociones, los conceptos y el vocabulario de la inteligencia artificial.", "/glossaire/"],
      ["Blog de Albexia", "Encuentra análisis, descubrimientos y comparativas sobre la IA.", "/blog/"],
    ],
    stepsTitle: "¿Cómo explorar Albexia?",
    steps: [
      ["Identifica tu necesidad", "Elige un campo que corresponda a tu actividad o a tu proyecto."],
      ["Descubre las soluciones", "Lee las fichas detalladas para entender las funciones y los usos."],
      ["Toma tu decisión", "Usa la información y las comparativas para orientar tu selección."],
    ],
    famEyebrow: "Un ecosistema en evolución",
    famTitle: "La inteligencia artificial abre nuevos horizontes",
    famText: "Las herramientas de IA no responden todas a las mismas necesidades. Algunas acompañan a los creadores, otras facilitan el trabajo de los desarrolladores, los investigadores o las empresas. Organizar estas soluciones por campo permite entender mejor sus usos y descubrir posibilidades a veces desconocidas.",
    famCta: "Explorar las comparativas ↗",
    finTitle: "Tu próximo descubrimiento empieza aquí",
    finText: "Cientos de posibilidades por descubrir, un universo de soluciones por explorar. Encuentra tu próxima herramienta con Albexia.",
    finCta: "Explorar todas las herramientas ↗",
  },
};

// Images du prototype (chemins Unsplash, à migrer plus tard sur le domaine Albexia).
const HUB_IMG = {
  heroMain: "https://images.unsplash.com/photo-1498050108023-c5249f4df085?auto=format&fit=crop&w=1000&q=85",
  heroTop:  "https://images.unsplash.com/photo-1511379938547-c1f69419868d?auto=format&fit=crop&w=600&q=85",
  heroBot:  "https://images.unsplash.com/photo-1545235617-9465d2a55698?auto=format&fit=crop&w=600&q=85",
  res: [
    "https://images.unsplash.com/photo-1516321318423-f06f85e504b3?auto=format&fit=crop&w=700&q=80",
    "https://images.unsplash.com/photo-1456513080510-7bf3a84b82f8?auto=format&fit=crop&w=700&q=80",
    "https://images.unsplash.com/photo-1497366754035-f200968a6e72?auto=format&fit=crop&w=700&q=80",
  ],
  fam:   "https://images.unsplash.com/photo-1521737711867-e3b97375f902?auto=format&fit=crop&w=1000&q=85",
  final: "https://images.unsplash.com/photo-1519389950473-47ba0277781c?auto=format&fit=crop&w=1500&q=85",
};

function genererPageHub(langue, categories, helpers) {
  const { navHTML, footerHTML, seoHeadTags, sharedJS, R, SITE_ORIGIN, escHtml } = helpers;
  const T = HUB_TXT[langue] || HUB_TXT.fr;
  // Une carte n'apparaît que si la catégorie a une description dans cette langue.
  const tri = categories
    .filter(c => (libelleCategorie(c.name, langue).desc || '').trim() !== '')
    .sort((a, b) => b.count - a.count);
  // Chiffres réels : toutes les catégories traduites dans cette langue (avec leurs outils).
  const total = categories.reduce((s, c) => s + c.count, 0);
  const N = tri.length;
  const NTotal = categories.length;
  const pad = n => String(n).padStart(2, '0');

  const hubSeo = helpers.hubSeo || {};
  const titreTag = hubSeo['meta_title_' + langue] || `${T.repTitle} — Albexia (${total} outils IA)`;
  const descTag = hubSeo['meta_desc_' + langue] || `${T.repLead} — ${total} outils IA dans ${N} catégories.`;
  // Le hub existe en FR, EN et ES : on déclare les trois versions pour hreflang.
  const langueUrls = {
    fr: `${SITE_ORIGIN}/categorie/fr/`,
    en: `${SITE_ORIGIN}/categorie/en/`,
    es: `${SITE_ORIGIN}/categorie/es/`,
  };
  const { canonicalUrl, hreflangTags } = seoHeadTags(langue, langueUrls);

  const cartes = tri.map((c, i) => {
    const i18n = libelleCategorie(c.name, langue);
    return `<a class="hub-card" href="/categorie/${langue}/${c.slug}/">
        <div class="hub-card-num">${pad(i + 1)} / ${pad(N)}</div>
        <div class="hub-card-body">
          <h3>${escHtml(i18n.name)}</h3>
          <p>${escHtml(tronquerDescription(i18n.desc, 300))}</p>
        </div>
        <div class="hub-card-foot"><span><strong>${c.count}</strong> ${c.count > 1 ? T.outils : T.outil}</span><span class="hub-arrow">↗</span></div>
      </a>`;
  }).join('');

  const etapes = T.steps.map((st, i) => `
      <article class="hub-step"><div class="hub-step-num">${pad(i + 1)}</div><h3>${escHtml(st[0])}</h3><p>${escHtml(st[1])}</p></article>`).join('');
  const ressources = T.res.map((r, i) => `
      <a class="hub-explore-card" href="${r[2]}"><img loading="lazy" src="${HUB_IMG.res[i]}" alt=""><div><h3>${escHtml(r[0])}</h3><p>${escHtml(r[1])}</p></div></a>`).join('');

  return `<!DOCTYPE html>
<html lang="${langue}" data-static-lang>
<head>
<meta charset="UTF-8">
  <script src="${R}js/theme.js"></script>
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escHtml(titreTag)}</title>
<meta name="description" content="${escHtml(descTag)}">
<link rel="canonical" href="${canonicalUrl}">
${hreflangTags}
<link rel="stylesheet" href="${R}css/style.css">
<link rel="stylesheet" href="${R}css/categorie.css">
<link rel="stylesheet" href="${R}css/hub-categories.css">
  <link rel="stylesheet" href="${R}css/themes.css">
</head>
<body>

${navHTML(langue)}

<main class="hub-page">

  <section class="hub-hero">
    <div class="hub-wrap hub-hero-layout">
      <div>
        <h1>${escHtml(T.h1)}</h1>
        <p class="hub-hero-copy">${escHtml(T.lead)}</p>
        <div class="hub-actions">
          <a href="#categories" class="hub-btn-dark">${escHtml(T.ctaCats)}</a>
          <a href="/index.html#tools" class="hub-btn-light">${escHtml(T.ctaTools)}</a>
        </div>
      </div>
      <div class="hub-gallery">
        <div class="hub-gallery-main">
          <img src="${HUB_IMG.heroMain}" alt="">
          <div class="hub-gallery-label">${escHtml(T.heroLabel)}</div>
        </div>
        <img src="${HUB_IMG.heroTop}" alt="">
        <img src="${HUB_IMG.heroBot}" alt="">
      </div>
    </div>
  </section>

  <div class="hub-wrap">

    <div class="hub-stats">
      <div class="hub-stat"><strong>${total}</strong><span>${T.statTools}</span></div>
      <div class="hub-stat"><strong>${NTotal}</strong><span>${T.statCats}</span></div>
      <div class="hub-stat"><strong>03</strong><span>${T.statLangs}</span></div>
    </div>

    <section id="categories" class="hub-section">
      <div class="hub-section-head">
        <div>
          <h2>${escHtml(T.repTitle)}</h2>
          <p>${escHtml(T.repLead)}</p>
        </div>
        <div class="hub-note">${NTotal} ${escHtml(T.domains)}</div>
      </div>
      <div class="hub-grid">${cartes}</div>
    </section>

    <section class="hub-fam">
      <div class="hub-fam-img"><img loading="lazy" src="${HUB_IMG.fam}" alt=""></div>
      <div class="hub-fam-body">
        <div class="hub-eyebrow">${escHtml(T.famEyebrow)}</div>
        <h2>${escHtml(T.famTitle)}</h2>
        <p>${escHtml(T.famText)}</p>
      </div>
    </section>

    <section class="hub-explore">
      <h2>${escHtml(T.discTitle)}</h2>
      <p class="hub-explore-lead">${escHtml(T.discLead)}</p>
      <div class="hub-explore-grid">${ressources}
      </div>
    </section>

    <section class="hub-steps">
      <h2>${escHtml(T.stepsTitle)}</h2>
      <div class="hub-steps-grid">${etapes}
      </div>
    </section>

    <section class="hub-final">
      <img loading="lazy" src="${HUB_IMG.final}" alt="">
      <div class="hub-final-inner">
        <h2>${escHtml(T.finTitle)}</h2>
        <p>${escHtml(T.finText)}</p>
        <a href="/index.html#tools">${escHtml(T.finCta)}</a>
      </div>
    </section>

  </div>
</main>

${footerHTML(langue)}
${sharedJS ? sharedJS() : ''}
</body>
</html>`;
}

function buildToolCardSSR(t, langue) {
  const priceLabels = {
    fr: { free: 'Gratuit', freemium: 'Freemium', paid: 'Payant' },
    en: { free: 'Free',    freemium: 'Freemium', paid: 'Paid' },
    es: { free: 'Gratis',  freemium: 'Freemium', paid: 'De pago' },
  };
  const priceLabel = priceLabels[langue] || priceLabels.fr;
  const slug = slugifyFallback(t.name) || String(t.id || '');
  const iconHtml = t.favicon
    ? `<img src="${t.favicon}" alt="${t.name}" class="tool-favicon">`
    : `<span class="tool-ico-fallback">${t.emoji || '✨'}</span>`;
  const pageUrl = t.url || '#';

  return `      <article class="tool-card" data-tool-slug="${slug}" onclick="window.location.href='${pageUrl}'">
        ${t.verifie === true ? '<span class="tool-check" role="img" aria-label="Vérifié" title="Vérifié"><svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M5 12.5l4.2 4.2L19 7" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span>' : ''}
        <div class="tool-head">
          <div class="tool-ico">${iconHtml}</div>
          <div style="flex:1">
            <div class="tool-name">${t.name}</div>
            <div class="tool-cat">${categoryName(t.category, langue)}</div>
          </div>
        </div>
        <p class="tool-desc">${t.description || ''}</p>
        <div class="tool-foot">
          <span class="price-tag price-${t.price}">${priceLabel[t.price] || ''}</span>
          <span class="tool-rating-badge" data-slug="${slug}"></span>
        </div>
      </article>`;
}

module.exports = {
  categoryName,
  canonicalCategory,
  slugifyFallback,
  genererPagesCategories,
  genererPageCategorie,
  CATEGORY_META,
};
