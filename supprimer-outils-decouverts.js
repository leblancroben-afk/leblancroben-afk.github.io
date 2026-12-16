
const admin = require("firebase-admin");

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

async function diagnostiquerOutilsDecouverts() {
  console.log("Recherche des traductions des outils découverts...\n");

  const snapshot = await db.collection("outils").get();

  const documents = [];

  snapshot.forEach(doc => {
    const id = doc.id;
    const match = id.match(/^(.+)-(en|es)$/);

    if (!match) return;

    const idBase = match[1];
    const langue = match[2];

    if (idBase.length <= 5) return;

    documents.push({
      id: id,
      idBase,
      langue: langue.toUpperCase(),
      nom: doc.data().name || "(nom absent)"
    });
  });

  documents.sort((a, b) =>
    a.idBase.localeCompare(b.idBase) ||
    a.langue.localeCompare(b.langue)
  );

  console.log("--------------------------------");
  console.log(`TOTAL : ${documents.length} document(s)`);
  console.log(`EN : ${documents.filter(d => d.langue === "EN").length}`);
  console.log(`ES : ${documents.filter(d => d.langue === "ES").length}`);
  console.log("--------------------------------\n");

  documents.forEach((doc, index) => {
    console.log(
      `${index + 1}. [${doc.langue}] ${doc.nom}\n   ID : ${doc.id}`
    );
  });

  console.log("\nSIMULATION TERMINÉE.");
  console.log("Aucun document n'a été modifié ni supprimé.");
}

diagnostiquerOutilsDecouverts().catch(error => {
  console.error("Erreur :", error);
  process.exitCode = 1;
});
