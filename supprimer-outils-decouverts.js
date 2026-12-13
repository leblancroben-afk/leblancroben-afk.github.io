
const admin = require("firebase-admin");

const SOURCES_AUTOMATIQUES = [
  "hacker_news",
  "tavily",
  "product_hunt"
];

// Mode sécurisé : aucune suppression sans confirmation.
const CONFIRMER = process.env.CONFIRMER_SUPPRESSION === "true";

if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
  console.error("Erreur : FIREBASE_SERVICE_ACCOUNT est manquant.");
  process.exit(1);
}

const serviceAccount = JSON.parse(
  process.env.FIREBASE_SERVICE_ACCOUNT
);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const db = admin.firestore();

async function supprimerOutilsDecouverts() {
  const documents = [];

  console.log("Recherche des outils ajoutés automatiquement...\n");

  for (const source of SOURCES_AUTOMATIQUES) {
    const snapshot = await db
      .collection("outils")
      .where("source_decouverte", "==", source)
      .get();

    console.log(`${source} : ${snapshot.size} document(s)`);

    snapshot.forEach(doc => {
      documents.push({
        ref: doc.ref,
        nom: doc.data().name || doc.id,
        source
      });
    });
  }

  console.log("\n--------------------------------");
  console.log(`TOTAL : ${documents.length} outil(s) trouvé(s)`);
  console.log("--------------------------------\n");

  if (documents.length === 0) {
    console.log("Aucun outil automatique à supprimer.");
    return;
  }

  documents.forEach((doc, index) => {
    console.log(`${index + 1}. ${doc.nom} (${doc.source})`);
  });

  if (!CONFIRMER) {
    console.log("\nMODE SIMULATION : aucun document n'a été supprimé.");
    console.log("Pour confirmer la suppression, relance avec :");
    console.log("CONFIRMER_SUPPRESSION=true");
    return;
  }

  console.log("\nSuppression en cours...");

  let supprimes = 0;

  for (let i = 0; i < documents.length; i += 400) {
    const batch = db.batch();
    const lot = documents.slice(i, i + 400);

    lot.forEach(doc => batch.delete(doc.ref));

    await batch.commit();
    supprimes += lot.length;

    console.log(`${supprimes}/${documents.length} supprimé(s)`);
  }

  console.log(`\nTerminé : ${supprimes} document(s) supprimé(s).`);
}

supprimerOutilsDecouverts()
  .catch(error => {
    console.error("Erreur :", error);
    process.exitCode = 1;
  });
