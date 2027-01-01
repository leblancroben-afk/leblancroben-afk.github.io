// Boutons « J'aime » partagés par les cartes d'outils de toutes les pages.
const _likesState = {
  map: {},
  loaded: false,
  loading: null,
  uid: null,
};

function langueLikes() {
  return window.state?.langue || document.documentElement.lang || 'fr';
}

function setLikeBtn(btn, count, liked) {
  btn.classList.toggle('liked', !!liked);
  btn.firstChild.textContent = liked ? '♥ ' : '♡ ';
  btn.querySelector('.like-count').textContent = count;
}

function likeBtnHtml(slug) {
  const lang = langueLikes();
  const labels = { fr: "J'aime", en: 'Like', es: 'Me gusta' };
  const label = window.t ? window.t('home.like.label', lang) : (labels[lang] || labels.fr);
  return `<button class="like-btn" type="button" data-slug="${slug}"
    onclick="event.stopPropagation(); event.preventDefault(); window.toggleToolLike(event, this)"
    aria-label="${label}" title="${label}">♡ <span class="like-count">0</span></button>`;
}

async function refreshToolLikes() {
  if (_likesState.loaded) return;
  if (!_likesState.loading) {
    _likesState.loading = (async () => {
      const { db, collection, getDocs } = await import('./firebase-config.js');
      const snap = await getDocs(collection(db, 'tool_likes'));
      const map = {};
      snap.forEach(d => { map[d.id] = d.data().liked_by || []; });
      _likesState.map = map;
      _likesState.loaded = true;
    })().catch(e => {
      _likesState.loading = null;
      console.warn('[likes] compteurs indisponibles :', e);
    });
  }
  await _likesState.loading;
}

function applyLikesToDOM() {
  document.querySelectorAll('.like-btn[data-slug]').forEach(btn => {
    const likedBy = _likesState.map[btn.dataset.slug] || [];
    setLikeBtn(btn, likedBy.length, !!(_likesState.uid && likedBy.includes(_likesState.uid)));
  });
}

async function hydrateToolLikes() {
  await refreshToolLikes();
  applyLikesToDOM();
}

window.hydrateToolLikes = hydrateToolLikes;
window.toggleToolLike = async function (event, btn, retour = false) {
  if (event) { event.preventDefault(); event.stopPropagation(); }
  const slug = btn.dataset.slug;
  if (!slug || btn.disabled) return;
  btn.disabled = true;
  try {
    const { db, auth, doc, getDoc, setDoc, updateDoc, arrayUnion, arrayRemove, onAuthStateChanged } = await import('./firebase-config.js');
    const user = await new Promise(resolve => {
      const off = onAuthStateChanged(auth, currentUser => { off(); resolve(currentUser); });
    });
    const uid = user ? user.uid : null;
    if (!uid) {
      if (retour) { alert('Connexion impossible pour le moment. Réessayez.'); return; }
      const { loginWithGoogle } = await import('./auth.js');
      const result = await loginWithGoogle();
      if (!result.ok) { alert(result.error || 'Connexion annulée.'); return; }
      btn.disabled = false;
      return window.toggleToolLike(event, btn, true);
    }
    const ref = doc(db, 'tool_likes', slug);
    const snap = await getDoc(ref);
    const likedBy = snap.exists() ? (snap.data().liked_by || []) : [];
    const alreadyLiked = likedBy.includes(uid);
    if (!snap.exists()) await setDoc(ref, { liked_by: [uid] });
    else await updateDoc(ref, { liked_by: alreadyLiked ? arrayRemove(uid) : arrayUnion(uid) });
    _likesState.map[slug] = alreadyLiked ? likedBy.filter(id => id !== uid) : [...likedBy, uid];
    applyLikesToDOM();
  } catch (e) {
    console.error('[likes] action impossible :', e);
    const lang = langueLikes();
    const messages = {
      fr: "Impossible d'enregistrer votre J'aime.",
      en: 'Unable to save your like.',
      es: 'No se pudo guardar tu Me gusta.',
    };
    alert((window.t ? window.t('home.like.error', lang) : (messages[lang] || messages.fr))
      + '\n(' + (e.code || e.message || e) + ')');
  } finally {
    btn.disabled = false;
  }
};

(async () => {
  try {
    const { auth, onAuthStateChanged } = await import('./firebase-config.js');
    onAuthStateChanged(auth, user => {
      _likesState.uid = user ? user.uid : null;
      applyLikesToDOM();
    });
  } catch (e) { /* Firebase unavailable: likes remain read-only. */ }
})();

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', hydrateToolLikes, { once: true });
} else {
  hydrateToolLikes();
}
