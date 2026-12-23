// Contact and legal pages: /contact, /terms, /privacy, /refunds.
//
// Set these in Render (service -> Environment) rather than in code, so they stay out of the public repository:
//   SUPPORT_EMAIL         public contact address, e.g. support@yourdomain.com
//   BUSINESS_NAME         the legal name of whoever runs VYBE.TV (default: VYBE.TV)
//   BUSINESS_JURISDICTION governing law, e.g. "the State of Texas, USA" (default: where the operator is established)
//
// These are templates written to match how VYBE.TV actually works. They are not legal advice:
// have a lawyer review them before launch, especially for an adult site that takes payments.
const UPDATED = 'December 21, 2026';

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function settings() {
  const email = (process.env.SUPPORT_EMAIL || '').trim();
  const validEmail = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email) ? email : '';
  return {
    email: validEmail,
    name: (process.env.BUSINESS_NAME || '').trim() || 'VYBE.TV',
    law: (process.env.BUSINESS_JURISDICTION || '').trim() || 'the country and state where the operator of VYBE.TV is established',
  };
}

// "email us at x" or a fallback when no address is set yet.
function contactLine(s) {
  return s.email
    ? `email us at <a href="mailto:${esc(s.email)}">${esc(s.email)}</a>`
    : 'contact us through the details on our <a href="/contact">Contact page</a>';
}

function layout(title, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${esc(title)} · VYBE.TV</title>
  <meta name="theme-color" content="#0a0a0a" />
  <link rel="icon" href="/icons/favicon.svg" type="image/svg+xml" />
  <link rel="stylesheet" href="/style.css" />
</head>
<body class="legal-body">
  <main class="legal">
    <header class="legal-head"><a href="/" class="logo legal-logo">VYBE.TV<span>18+</span></a><a href="/" class="ghost small-btn legal-back">← Back to VYBE.TV</a></header>
    <h1>${esc(title)}</h1>
    <p class="muted small">Last updated: ${UPDATED}</p>
    ${body}
    ${footer()}
  </main>
</body>
</html>`;
}

function footer() {
  return `<nav class="legal-links"><a href="/terms">Terms</a><a href="/privacy">Privacy</a><a href="/refunds">Refunds</a><a href="/contact">Contact</a></nav>`;
}

const pages = {
  contact: s => ['Contact us', `
    <p>We read every message. We usually reply within 1–2 business days.</p>
    ${s.email ? `
    <div class="legal-card">
      <p class="muted small">Email</p>
      <p class="legal-email"><a href="mailto:${esc(s.email)}">${esc(s.email)}</a></p>
    </div>` : `
    <div class="legal-card"><p>Our support email is being set up. In the meantime, use the <b>Report</b> button in the app for anything about another member.</p></div>`}
    <h2>What to include</h2>
    <ul>
      <li><b>Account or billing:</b> the email address on your account, and for payments the date, amount and any order number.</li>
      <li><b>Reporting someone:</b> the fastest way is the <b>Report</b> button during a video date, or <b>⋯ → Report</b> in a conversation. That sends our moderators the details automatically.</li>
      <li><b>Deleting your account:</b> you can do this yourself any time in <b>Account → Delete account</b>.</li>
    </ul>
    <h2>Urgent safety issues</h2>
    <ul>
      <li>If anyone is in immediate danger, contact your local emergency services first.</li>
      <li>If you see anyone who may be under 18, report them in the app straight away${s.email ? ` and ${contactLine(s)} with "Underage" in the subject` : ''}. We treat these reports as our top priority.</li>
      <li>Child sexual abuse material can also be reported to the National Center for Missing &amp; Exploited Children at <a href="https://report.cybertip.org" rel="noopener">report.cybertip.org</a>.</li>
    </ul>
    <h2>Law enforcement</h2>
    <p>Law enforcement requests should be sent${s.email ? ` to <a href="mailto:${esc(s.email)}">${esc(s.email)}</a>` : ' through our support email'} from an official address, with the legal process attached.</p>
    <p class="muted small">VYBE.TV is operated by ${esc(s.name)}.</p>`],

  terms: s => ['Terms of Service', `
    <p>These terms are an agreement between you and ${esc(s.name)} ("VYBE.TV", "we", "us") about using VYBE.TV, a live video dating service for adults. By creating an account you accept these terms and our <a href="/privacy">Privacy Policy</a>. If you don't agree, don't use VYBE.TV.</p>

    <h2>1. Adults only</h2>
    <ul>
      <li>You must be at least 18 years old, and old enough to view adult content where you live. Everyone who appears on your camera must also be 18 or older and must have agreed to appear.</li>
      <li>Before your first video date you must verify a government photo ID (or pass an age check). We may ask you to verify again at any time.</li>
      <li>Accounts of anyone under 18 are banned permanently, and we may report them to the authorities.</li>
      <li>Don't use VYBE.TV where adult content is illegal for you.</li>
    </ul>

    <h2>2. Your account</h2>
    <ul>
      <li>Give accurate information, including your real date of birth. One account per person; don't share it or sell it.</li>
      <li>Keep your password safe. You're responsible for what happens on your account.</li>
      <li>You can delete your account at any time in Account → Delete account.</li>
    </ul>

    <h2>3. Community rules</h2>
    <p>You agree that you will not:</p>
    <ul>
      <li>involve anyone under 18 in any way, or any sexual content involving minors (we have zero tolerance and report it to the authorities);</li>
      <li>record, screenshot, stream or share anything from another member's video, audio or messages;</li>
      <li>show nudity or sexual content outside categories marked <b>18+ Explicit</b>, in your profile photo, in private calls, or in messages;</li>
      <li>pressure anyone or continue after they say no or leave; everyone can stop or leave at any time, including after receiving a gift;</li>
      <li>harass, threaten, or post hateful content; impersonate anyone; or use someone else's photos;</li>
      <li>ask for or offer money, payment outside VYBE.TV, or paid sexual services; promote other sites; or spam;</li>
      <li>anything illegal, including content involving violence, non-consent, or anyone who hasn't agreed to appear;</li>
      <li>sexual content or roleplay involving minors or age-play, incest or step-family scenes, non-consent, animals, anyone drunk, drugged or asleep, blood, scat or extreme violence, in any category;</li>
      <li>attack, scrape, or interfere with the service, or try to get around bans, blocks, age or ID checks.</li>
    </ul>

    <h2>4. 18+ Explicit categories</h2>
    <p>Some categories allow nudity and sexual content between consenting adults. You choose to enter them and confirm you want to see explicit content each time. You are responsible for what you show on your camera. VYBE.TV doesn't record or store video or audio: it travels directly between the two people in a video date.</p>

    <h2>5. Moderation</h2>
    <ul>
      <li>We review reports, ID checks and profile photos. We may remove content, block matching, suspend or permanently ban accounts that break these terms or put others at risk, with or without notice.</li>
      <li>Accounts reported by several different people may be suspended automatically while we review them.</li>
      <li>We may share information with law enforcement where the law requires it or someone's safety is at risk.</li>
    </ul>

    <h2>6. Tokens, gifts and Premium</h2>
    <ul>
      <li><b>Tokens</b> are a virtual item you can buy and use inside VYBE.TV to send gifts, unlock posts and buy Premium. They are not money, have no cash value, can't be exchanged for money, and can't be transferred except by sending gifts or unlocking posts.</li>
      <li><b>Unlocking a post</b> sends its price in tokens to the member who posted it and lets you view it in VYBE.TV for as long as it stays up. Unlocks are final. Posts can be deleted by the poster or removed by us, and you can't download, copy or share them.</li>
      <li><b>Gifts</b> send tokens from you to another member. Gifts are final. Sending a gift doesn't entitle you to anything from the person who receives it.</li>
      <li>Tokens you receive can be spent in VYBE.TV but can't currently be withdrawn as money.</li>
      <li><b>Premium</b> lasts for the period shown when you buy it and does not renew automatically.</li>
      <li>Purchases are handled by our payment processor. See our <a href="/refunds">Refund Policy</a>. If your account is banned for breaking these terms, unused tokens and Premium are forfeited where the law allows.</li>
      <li>We may change token packages, gift prices and Premium features in future; this doesn't affect tokens you've already bought.</li>
    </ul>

    <h2>7. Your content</h2>
    <p>You keep ownership of what you post. You give us permission to store and show your profile (name, age, photo, bio and interests) to other members, and to deliver your messages, so that the service works. You confirm you have the right to post it.</p>
    <p><b>Posts (photos and videos).</b> Only ID-verified members can post. Every post is reviewed before anyone else can see it, and we may decline or remove any post. By posting you confirm that:</p>
    <ul>
      <li>you made it or appear in it, and you own the rights to post and sell it;</li>
      <li>everyone shown is 18 or older, consented to being photographed or filmed, and consented to it being posted and sold on VYBE.TV, and you can show proof of their age and consent if we ask;</li>
      <li>it contains nothing on the off-limits list in section 3, no one who didn't agree to appear, and no one's private information.</li>
    </ul>
    <p>You give us permission to store your posts and show them to members who can view them (everyone for free posts, buyers for paid ones). Delete a post at any time; people who unlocked it will lose access. Recording, downloading or sharing anyone's posts outside VYBE.TV is not allowed and may get you banned.</p>

    <h2>8. Meeting people</h2>
    <p>We don't run criminal background checks, and ID verification doesn't guarantee anyone's identity or intentions. Be careful about sharing personal details and meeting in person. The <b>Safety tips</b> in the app’s main menu can help.</p>

    <h2>9. The service</h2>
    <p>VYBE.TV is provided "as is". We work to keep it running but don't promise it will always be available, error-free, or that you'll find a match. We may change or stop features.</p>

    <h2>10. Liability</h2>
    <p>To the extent the law allows, ${esc(s.name)} is not liable for indirect or consequential losses, or for the behavior of other members, and our total liability to you is limited to the amount you paid us in the 12 months before the claim. Nothing in these terms limits liability that can't be limited by law.</p>

    <h2>11. Ending your account</h2>
    <p>You can stop using VYBE.TV and delete your account at any time. We may end your access if you break these terms. Sections 6, 7, 10 and 12 continue to apply afterwards.</p>

    <h2>12. Governing law</h2>
    <p>These terms are governed by the laws of ${esc(s.law)}, unless the law where you live gives you rights that can't be overridden.</p>

    <h2>13. Changes</h2>
    <p>We may update these terms. If changes are significant we'll let you know in the app before they apply. Continuing to use VYBE.TV after that means you accept them.</p>

    <h2>14. Contact</h2>
    <p>Questions about these terms? ${contactLine(s).replace(/^./, c => c.toUpperCase())}.</p>`],

  privacy: s => ['Privacy Policy', `
    <p>This policy explains what ${esc(s.name)} ("VYBE.TV", "we") collects when you use VYBE.TV, why, and your choices. We don't sell your personal information.</p>

    <h2>What we collect</h2>
    <ul>
      <li><b>Account:</b> your email address, a securely hashed password (we can't read it), and your date of birth.</li>
      <li><b>Profile:</b> display name, gender, who you're looking for, age range, bio, interests and profile photo. Photos are reviewed by a moderator before other members see them.</li>
      <li><b>ID verification:</b> a photo of your ID and a selfie. Our server runs an automatic face check on them (no outside company sees them), and a moderator reviews them. They are stored encrypted and <b>deleted as soon as the moderator decides</b>. We keep only the result, the type of ID, and your verified date of birth. If you take the selfie age check instead, the photo is analyzed and not kept, unless a moderator needs to review it; it is then deleted once they decide.</li>
      <li><b>Activity:</b> likes, matches, blocks, reports you make or receive, messages with your matches, and your token purchases, gifts and Premium.</li>
      <li><b>Notifications:</b> if you turn them on, a technical address for your device that lets us send notifications.</li>
      <li><b>Technical:</b> your IP address and basic request logs, used for security, rate limiting and fixing problems.</li>
    </ul>

    <h2>What we don't collect</h2>
    <ul>
      <li><b>Video and audio are never recorded or stored.</b> They travel directly between you and the other person (peer-to-peer, encrypted). In some networks they pass through a relay server that can't see the content.</li>
      <li>The text chat during a video date is passed to the other person and not stored.</li>
    </ul>

    <h2>How we use it</h2>
    <ul>
      <li>To run the service: matching you with people, showing your profile, delivering messages, calls, gifts and notifications.</li>
      <li>To keep VYBE.TV adults-only and safe: age and ID checks, reviewing reports and photos, and preventing abuse, fraud and ban evasion.</li>
      <li>To process purchases and keep an accurate record of tokens.</li>
      <li>To meet legal obligations, and to respond to lawful requests from authorities.</li>
    </ul>

    <h2>Who can see what</h2>
    <ul>
      <li><b>Other members</b> see your display name, age, gender, bio, interests, approved photo, Premium badge, and whether you're online if you've matched. They never see your email or date of birth.</li>
      <li><b>Moderators</b> see what they need to review ID checks, photos and reports, including the messages between two people when one reports the other.</li>
      <li><b>Service providers</b> that help us run VYBE.TV: our hosting provider (Render), network services that help video calls connect, our payment processor (which handles your card details; we never see them), and the push notification services of Google, Apple or your browser (notifications never include message text).</li>
      <li><b>Authorities</b>, when the law requires it or to protect someone's safety, including reporting suspected child sexual abuse material.</li>
    </ul>

    <h2>Cookies and storage</h2>
    <p>We use one essential cookie to keep you logged in, and your browser's storage for a few preferences (such as your last category). We don't use advertising or tracking cookies.</p>

    <h2>How long we keep it</h2>
    <ul>
      <li>ID and verification photos: until a moderator decides, then deleted.</li>
      <li>Your account, profile, messages and token history: until you delete your account. Deleting it removes your profile, photo, likes, matches and messages.</li>
      <li>Reports and records needed for safety, fraud prevention, accounting or legal reasons may be kept longer, without linking them to your profile where possible.</li>
    </ul>

    <h2>Your choices and rights</h2>
    <ul>
      <li>Edit your profile any time, and remove your photo.</li>
      <li>Turn notifications on or off in Account.</li>
      <li>Delete your account in Account → Delete account.</li>
      <li>Depending on where you live, you may have the right to access, correct, delete or get a copy of your information, or to object to how we use it. To ask, ${contactLine(s)}. You can also complain to your local data protection authority.</li>
    </ul>

    <h2>Security</h2>
    <p>Passwords are hashed, logins use secure cookies, ID photos are encrypted, and the site uses HTTPS. No system is perfectly secure, so please use a strong password you don't use elsewhere.</p>

    <h2>Adults only</h2>
    <p>VYBE.TV is not for anyone under 18. If we learn an account belongs to someone under 18, we ban it and delete its information, except what we must keep or report by law.</p>

    <h2>Changes</h2>
    <p>We'll update this page when our practices change and tell you in the app about significant changes.</p>

    <h2>Contact</h2>
    <p>Questions about your privacy? ${contactLine(s).replace(/^./, c => c.toUpperCase())}.</p>`],

  refunds: s => ['Refund Policy', `
    <p>This policy covers tokens and Premium bought on VYBE.TV. It is part of our <a href="/terms">Terms of Service</a>.</p>

    <h2>Tokens</h2>
    <ul>
      <li>Tokens are delivered to your account immediately after payment.</li>
      <li><b>Tokens you've spent</b> (on gifts or Premium) can't be refunded, because they've already been used.</li>
      <li><b>Unused tokens:</b> if you ask within 14 days of buying and haven't used any tokens from that purchase, we'll refund it. After that, purchases are final unless the law requires otherwise.</li>
    </ul>

    <h2>Gifts</h2>
    <p>Gifts are final once sent, and the tokens go to the person who received them. Gifts can't be reversed because of how a video date or conversation went.</p>

    <h2>Premium</h2>
    <p>Premium starts as soon as you buy it and doesn't renew automatically, so you're never charged again unless you choose to buy more. Premium time already used can't be refunded.</p>

    <h2>Problems we always fix</h2>
    <ul>
      <li>You were charged but didn't receive your tokens.</li>
      <li>You were charged twice for the same purchase.</li>
      <li>Someone used your card or account without permission. Tell us straight away so we can secure your account.</li>
    </ul>

    <h2>How to ask for a refund</h2>
    <p>${contactLine(s).replace(/^./, c => c.toUpperCase())} from the email address on your account, with the date and amount of the purchase. We reply within 1–2 business days, and approved refunds go back to the original payment method. Your bank may take 5–10 business days to show it.</p>

    <h2>Chargebacks</h2>
    <p>Please contact us before disputing a charge with your bank; we can usually fix it faster. If a payment is disputed, we may pause the account and remove the tokens from that purchase while it's resolved.</p>

    <h2>Your legal rights</h2>
    <p>Nothing in this policy limits rights you have under the consumer laws where you live. Where those laws give you a right to cancel digital purchases, you agree that tokens are delivered immediately and that the right to cancel ends once you use them.</p>`],
};

// Express routes: /contact, /terms, /privacy, /refunds
function routes(app) {
  for (const [path, build] of Object.entries(pages)) {
    app.get(`/${path}`, (req, res) => {
      const [title, body] = build(settings());
      res.set('Cache-Control', 'no-cache').type('html').send(layout(title, body));
    });
  }
}

module.exports = { routes, settings };
