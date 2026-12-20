# Fundus

Persönliche Kleiderschrank- und Outfit-App. Läuft komplett im Browser (auch als Homescreen-App auf dem iPhone).

- Daten und Bilder liegen nur auf dem Gerät (IndexedDB). Sicherung über Profil → „Sicherung speichern“.
- KI über die Gemini-API mit eigenem Schlüssel (Profil → Gemini). Produktbilder: Nano Banana 2 Lite / Pro.
- Freistellen ohne KI-Schlüssel: U²-Netp (Apache-2.0) mit onnxruntime-web (MIT) im Ordner `ml/`.

Hosting: beliebiger statischer Host (Vercel, Netlify, GitHub Pages). Kein Build-Schritt nötig.
