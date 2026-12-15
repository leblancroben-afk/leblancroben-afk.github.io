// Ajoute la balise Google Analytics 4 dans le <head> de chaque page HTML du site.
// Idempotent : une page qui contient déjà gtag n'est pas modifiée.
// Usage : GA4_ID=G-XXXXXXX node scripts/ajouter-ga4.js [--dry-run]
const fs = require('fs');
const path = require('path');

const id = process.env.GA4_ID || '';
if (!/^G-[A-Z0-9]{6,}$/.test(id)) {
  console.error('GA4_ID invalide (format attendu : G-XXXXXXXXXX)'); process.exit(1);
}
const dryRun = process.argv.includes('--dry-run');

const snippet = `
  <!-- Google Analytics 4 -->
  <script async src="https://www.googletagmanager.com/gtag/js?id=${id}"></script>
  <script>
    window.dataLayer = window.dataLayer || [];
    function gtag(){dataLayer.push(arguments);}
    gtag('js', new Date());
    gtag('config', '${id}');
  </script>`;

// admin/ n'est pas mesuré : ce sont des pages internes.
const IGNORES = new Set(['.git', 'node_modules', '.github', 'scripts', 'components', 'admin']);
let modifies = 0, deja = 0, sansHead = 0;

function parcourir(dir) {
  for (const nom of fs.readdirSync(dir)) {
    if (IGNORES.has(nom)) continue;
    const chemin = path.join(dir, nom);
    const st = fs.statSync(chemin);
    if (st.isDirectory()) { parcourir(chemin); continue; }
    if (!nom.endsWith('.html')) continue;
    const html = fs.readFileSync(chemin, 'utf8');
    if (html.includes('googletagmanager.com/gtag/js')) { deja++; continue; }
    const m = html.match(/<\/head>/i);
    if (!m) { sansHead++; console.warn('Pas de </head> :', chemin); continue; }
    if (!dryRun) fs.writeFileSync(chemin, html.replace(m[0], snippet + '\n' + m[0]));
    modifies++;
  }
}

parcourir(path.join(__dirname, '..'));
console.log(`${dryRun ? '[simulation] ' : ''}ajoutées: ${modifies} · déjà présentes: ${deja} · sans </head>: ${sansHead}`);
