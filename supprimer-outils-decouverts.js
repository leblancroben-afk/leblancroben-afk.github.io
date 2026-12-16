
const admin = require("firebase-admin");

const CONFIRMER =
  process.env.CONFIRMER_SUPPRESSION === "true";

// Liste exacte des 57 traductions identifiées.
const CIBLES = [
  ["a0Ib9IVdpgIcDsARFRyh", "Sigmita", ["en", "es"]],
  ["BusOKwdtg0gzSWXQWdh7", "Kenerate AI", ["en"]],
  ["CYWclMPgQAUhyU5Bkfx8", "Frostbyte", ["en", "es"]],
  ["D9PBarB3VzmFqiXUAga4", "Manus AI – My Computer", ["en", "es"]],
  ["DdLZA9NTO88dJ2oOTz8C", "Claude (Anthropic)", ["en", "es"]],
  ["DNF4UOnanVLsIQJiKBkd", "Notion 3.0 AI", ["en", "es"]],
  ["duCbZiTlncAlVBLeFeVs", "CoMemor", ["en", "es"]],
  ["Es0BubOFHVzYrQ62cWlC", "Pocket Invoice", ["en", "es"]],
  ["IK3Gd6qiC1gGfmMbCfHC", "Kavero Studio", ["en", "es"]],
  ["IWPFj1jZEHyKLwA8nR5h", "Merrai", ["en", "es"]],
  ["JEPNk31jUkARrCIUKiUZ", "Monochord", ["en", "es"]],
  ["jFxAlBQB7ZtKQ2UzNoIT", "JiffyLang", ["en", "es"]],
  ["JTeDbVl59lOwpYA6KsOW", "Cartesia", ["en", "es"]],
  ["k2s3PeuT9NcHEp8WF0Fw", "Google Gemini Code Assist", ["en", "es"]],
  ["kxWdw8fgs3EdN4HBfU6l", "Hemmingway Cloud", ["en", "es"]],
  ["Ky2bcmRaH6LgfMaAMbPm", "Vk-evolve", ["en", "es"]],
  ["l60vsmFhJP9HLtQRHNWc", "Elyro Simulated Company Platform", ["en", "es"]],
  ["LnXou0ndJ2Ux01UorkIt", "Fardesk", ["en", "es"]],
  ["lxcZ7Lowmww67kDX37rm", "Agent-hardware", ["en", "es"]],
  ["o66G7TBdYbenAQAChTQd", "Beautiful.ai", ["en", "es"]],
  ["OUhLeCB8LZr4QK97mati", "Offlane AI", ["en", "es"]],
  ["PeM8LfUoYfEuVEjBzNho", "Minimail", ["en", "es"]],
  ["rCBXf482yyoedLdG9Z6Y", "Free Tulz", ["en", "es"]],
  ["rTann4qZVW9CfNjxtCAY", "No Slop UI", ["en", "es"]],
  ["scpHCbWo2wSMPHW1IJv0", "MaaC", ["en", "es"]],
  ["TLQ5TiU0RzqRPn39jKqB", "ThumbnailsMaker", ["en", "es"]],
  ["WGnqfjuqClEfjSRYz0jf", "Glean Work AI", ["en", "es"]],
  ["XiVnK1Zfo7PdmFUPyuaH", "Agent Instincts", ["en", "es"]],
  ["XNSaojlXjyyRw56er1VI", "SimilarClip", ["en", "es"]]
];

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

async function supprimerTraductions() {
  const cibles = CIBLES.flatMap(([base, nom, langues]) =>
    langues.map(langue => ({
      id: `${base}-${langue}`,
      nom,
      langue: langue.toUpperCase()
    }))
  );

  console.log("Vérification des traductions ciblées...\n");

  const existants = [];

  for (const cible of cibles) {
    const ref = db.collection("outils").doc(cible.id);
    const doc = await ref.get();

    if (doc.exists) {
      existants.push({
        ref,
        id: cible.id,
        nom: doc.data().name || cible.nom,
        langue: cible.langue
      });
    } else {
      console.log(`ABSENT : ${cible.id}`);
    }
  }

  console.log("\n--------------------------------");
  console.log(`CIBLES PRÉVUES : ${cibles.length}`);
  console.log(`DOCUMENTS TROUVÉS : ${existants.length}`);
  console.log(`DOCUMENTS ABSENTS : ${cibles.length - existants.length}`);
  console.log("--------------------------------\n");

  existants.forEach((doc, index) => {
    console.log(
      `${index + 1}. [${doc.langue}] ${doc.nom}\n   ID : ${doc.id}`
    );
  });

  if (!CONFIRMER) {
    console.log("\nMODE SIMULATION : aucune suppression effectuée.");
    console.log("Pour confirmer, active la confirmation dans GitHub Actions.");
    return;
  }

  if (existants.length === 0) {
    console.log("\nAucun document à supprimer.");
    return;
  }

  console.log("\nSuppression des documents ciblés...");

  let totalSupprimes = 0;

  for (let i = 0; i < existants.length; i += 400) {
    const batch = db.batch();
    const lot = existants.slice(i, i + 400);

    lot.forEach(doc => batch.delete(doc.ref));

    await batch.commit();
    totalSupprimes += lot.length;

    console.log(`${totalSupprimes}/${existants.length} supprimé(s)`);
  }

  console.log(
    `\nTerminé : ${totalSupprimes} document(s) supprimé(s).`
  );
}

supprimerTraductions().catch(error => {
  console.error("Erreur :", error);
  process.exitCode = 1;
});
