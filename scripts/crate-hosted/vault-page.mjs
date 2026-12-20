// The vault reader page, served at /app/vault and at the OAuth callback. Static
// markup only: no inline script or style, nothing about the viewer. The text
// before the Connect button is the consent notice the grant depends on.
export const vaultConsentText = Object.freeze([
  'The access FieldNotes asks your account for can technically read everything in your vaults, including vault chats.',
  'Crate reads only pages and blocks.',
  'This browser holds the access. Crate’s server never sees your vault content.',
  'The access lasts up to 14 days. Reconnecting takes one click.',
]);

const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const vaultPageHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>FieldNotes vault reader · Crate</title>
  <link rel="stylesheet" href="/app/crate.css">
  <script type="module" src="/app/vault-app.js"></script>
</head>
<body>
  <main id="vault-root" class="vault-reader">
    <p><a href="/app/">Back to Crate</a></p>
    <h1>FieldNotes vault reader</h1>
    <section id="vault-consent">
      <p>Before you connect:</p>
      <ul>
${vaultConsentText.map(line => '        <li>' + escape(line) + '</li>').join('\n')}
      </ul>
      <button type="button" id="vault-connect">Connect FieldNotes</button>
    </section>
    <section id="vault-connected" hidden>
      <p>Connected. Access expires on <time id="vault-expiry"></time>.</p>
      <p id="vault-expiry-warning" class="vault-warning" role="alert" hidden>Access ends soon. Reconnect to keep reading.</p>
      <button type="button" id="vault-reconnect">Reconnect</button>
      <button type="button" id="vault-signout">Sign out of FieldNotes</button>
      <div id="vault-library" class="vault-library">
        <label class="vault-choice">Vault <select id="vault-choice"></select></label>
        <nav id="vault-pages" class="vault-pages" aria-label="Pages"></nav>
        <article id="vault-view" class="markdown vault-view" aria-live="polite"></article>
        <ul id="vault-warnings" class="vault-warnings"></ul>
      </div>
    </section>
    <p id="vault-status" role="status"></p>
    <section id="migrate-preview" class="vault-migrate" hidden>
      <h2>Copy crates to FieldNotes: preview</h2>
      <p>Nothing is copied. This runs in this browser, reads your crates and writes nothing.</p>
      <ul id="migrate-notes"></ul>
      <label>Crate <select id="migrate-crate"></select></label>
      <button type="button" id="migrate-run">Preview</button>
      <p id="migrate-status" role="status"></p>
      <div id="migrate-results"></div>
      <section id="migrate-grant" class="vault-migrate-grant">
        <h3>Allow copying to a vault</h3>
        <p>Crate will add copies of your Crate documents to your FieldNotes vault as new pages. It can't change or delete anything already in your vault. Your Crate originals stay. Crate's server never sees the content.</p>
        <p>FieldNotes asks once per vault.</p>
        <label>Vault <select id="migrate-grant-vault"></select></label>
        <p id="migrate-grant-target"></p>
        <button type="button" id="migrate-grant-allow" disabled>Allow copying to this vault</button>
        <button type="button" id="migrate-grant-revoke">Cancel / revoke</button>
        <p id="migrate-grant-status" role="status"></p>
      </section>
      <section id="migrate-copy" class="vault-migrate-copy">
        <h3>Copy one crate</h3>
        <p>One crate per run, into the vault chosen for it above, after copy access for that vault is granted. Copy access is revoked when the run ends.</p>
        <label>Crate <select id="migrate-copy-crate"></select></label>
        <button type="button" id="migrate-copy-review" disabled>Review copy</button>
        <p id="migrate-copy-confirm"></p>
        <button type="button" id="migrate-copy-start" disabled>Copy now</button>
        <p id="migrate-copy-status" role="status"></p>
        <ul id="migrate-copy-counts"></ul>
      </section>
    </section>
  </main>
</body>
</html>
`;
