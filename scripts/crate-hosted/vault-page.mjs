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
  <main id="vault-root">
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
      <button type="button" id="vault-reconnect">Reconnect</button>
      <button type="button" id="vault-signout">Sign out of FieldNotes</button>
    </section>
    <p id="vault-status" role="status"></p>
  </main>
</body>
</html>
`;
