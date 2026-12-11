/* ═══════════════════════════════════════
   Albexia — firebase-config.js
   Initialisation Firebase + exports Auth/DB
   ═══════════════════════════════════════ */

import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js';
import { getAuth, GoogleAuthProvider, signInWithPopup,
         createUserWithEmailAndPassword, signInWithEmailAndPassword,
         signOut, onAuthStateChanged, updateProfile }
  from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js';
import { getFirestore, initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
         doc, setDoc, getDoc, updateDoc,
         collection, addDoc, getDocs, deleteDoc, query, orderBy,
         where, increment, arrayUnion, arrayRemove, serverTimestamp, writeBatch,
         runTransaction, Timestamp,
         // ── Nouveaux exports pour les alertes/notifications (firestore.js) ──
         collectionGroup, onSnapshot }
  from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js';

const firebaseConfig = {
  apiKey:            "AIzaSyA6B14vp5wz-0em9eboEAXRVhHy7WF_Lvk",
  authDomain:        "albexia-dc650.firebaseapp.com",
  projectId:         "albexia-dc650",
  storageBucket:     "albexia-dc650.firebasestorage.app",
  messagingSenderId: "805830291200",
  appId:             "1:805830291200:web:c24122224c1abaf4360de5"
};

const app  = initializeApp(firebaseConfig);
const auth = getAuth(app);
let db;
try {
  db = initializeFirestore(app, {
    localCache: persistentLocalCache({
      tabManager: persistentMultipleTabManager(),
    }),
  });
} catch (err) {
  console.warn('[Firebase] Cache persistant indisponible, utilisation du cache mémoire :', err);
  db = getFirestore(app);
}
const googleProvider = new GoogleAuthProvider();

export {
  auth, db, googleProvider,
  GoogleAuthProvider, signInWithPopup,
  createUserWithEmailAndPassword, signInWithEmailAndPassword,
  signOut, onAuthStateChanged, updateProfile,
  doc, setDoc, getDoc, updateDoc,
  collection, addDoc, getDocs, deleteDoc, query, orderBy,
  // ── Nouveaux exports pour reviews.js ──
  where, increment, serverTimestamp, writeBatch,
  // ── Nouveaux exports pour les likes d'articles créateurs (firestore.js) ──
  arrayUnion, arrayRemove,
  // ── Nouveaux exports pour le quota transactionnel d'articles (firestore.js) ──
  runTransaction, Timestamp,
  // ── Nouveaux exports pour les alertes/notifications (firestore.js) ──
  collectionGroup, onSnapshot
};
