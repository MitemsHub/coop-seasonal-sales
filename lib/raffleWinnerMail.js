// lib/raffleWinnerMail.js
// The email the raffle desk sends the winner once the wheel has settled.
//
// Same SMTP account and visual language as the vendor login and the order
// reminders (lib/mailTransport.js), so the coop's mail looks like one hand wrote
// it. Sent only by an admin from the raffle desk — nothing sends it on its own.
import {
  createMailTransport,
  fromAddress,
  isMailConfigured,
  missingMailConfig,
} from './mailTransport.js'

export { isMailConfigured, missingMailConfig }

const money = (n) => `₦${Number(n || 0).toLocaleString('en-NG', { maximumFractionDigits: 0 })}`

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function raffleWinnerText({ memberName, memberId, cycleName, amount, orders, note }) {
  return [
    `Hello ${memberName || 'there'},`,
    '',
    `You are the winner of the ${cycleName || 'Coop Exhibition'} raffle.`,
    '',
    memberId ? `Member ID: ${memberId}` : '',
    Number(amount) > 0
      ? `Your confirmed exhibition spend: ${money(amount)}${Number(orders) > 0 ? ` (${orders} order${Number(orders) === 1 ? '' : 's'})` : ''}`
      : '',
    '',
    note ? note : 'The Coop will contact you shortly with the details of your prize.',
    '',
    'Thank you for shopping at the exhibition.',
    '',
    'Need help? customerservice@cbncoopng.com',
    '',
    '© 2026 CBN Coop Seasonal Sales',
  ]
    .filter((line) => line !== '')
    .join('\n')
}

export function raffleWinnerHtml({ memberName, memberId, cycleName, amount, orders, note }) {
  const name = escapeHtml(memberName || 'there')
  const cycle = escapeHtml(cycleName || 'Coop Exhibition')
  const id = escapeHtml(memberId || '')
  const spend = Number(amount) > 0
  const message = escapeHtml(
    note || 'The Coop will contact you shortly with the details of your prize.'
  )

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light only">
  <title>Raffle winner</title>
  <!--[if mso]>
  <style>table,td{font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif!important}</style>
  <![endif]-->
</head>
<body style="margin:0;padding:0;background-color:#fafaf9;font-family:'Geist Sans','Segoe UI',Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#fafaf9;">
    <tr>
      <td align="center" style="padding:40px 16px 56px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;background-color:#ffffff;border:1px solid #e7e5e1;border-radius:16px;overflow:hidden;box-shadow:0 1px 3px 0 rgba(16,15,12,0.05),0 1px 2px 0 rgba(16,15,12,0.06);">
          <tr>
            <td style="background-color:#1d6746;padding:32px 32px 28px;text-align:center;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto 14px;">
                <tr>
                  <td style="width:48px;height:48px;background-color:rgba(255,255,255,0.12);border-radius:12px;text-align:center;line-height:48px;font-size:22px;color:#ffffff;">
                    &#127942;
                  </td>
                </tr>
              </table>
              <h1 style="margin:0;font-size:20px;font-weight:650;letter-spacing:-0.02em;color:#ffffff;line-height:1.2;">
                CBN Coop Seasonal Sales
              </h1>
              <p style="margin:6px 0 0;font-size:12px;font-weight:500;letter-spacing:0.05em;text-transform:uppercase;color:rgba(255,255,255,0.7);">
                Raffle Winner
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:32px 32px 24px;">
              <p style="margin:0 0 6px;font-size:15px;font-weight:600;color:#141414;line-height:1.4;">
                Hello ${name},
              </p>
              <p style="margin:0 0 24px;font-size:14px;font-weight:400;color:#57534e;line-height:1.6;">
                You are the winner of the <strong style="color:#141414;">${cycle}</strong> raffle.
              </p>

              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f5f4f2;border:1px solid #e7e5e1;border-radius:12px;margin:0 0 24px;">
                <tr>
                  <td style="padding:20px;">
                    ${id ? `<p style="margin:0 0 4px;font-size:10px;font-weight:600;letter-spacing:0.1em;text-transform:uppercase;color:#76706a;">Member ID</p>
                    <p style="margin:0 0 12px;font-size:18px;font-weight:700;color:#1d6746;font-family:'Courier New',Courier,monospace;">${id}</p>` : ''}
                    ${spend ? `<p style="margin:0 0 4px;font-size:10px;font-weight:600;letter-spacing:0.1em;text-transform:uppercase;color:#76706a;">Confirmed exhibition spend</p>
                    <p style="margin:0;font-size:18px;font-weight:700;color:#141414;">${escapeHtml(money(amount))}${Number(orders) > 0 ? ` <span style="font-size:12px;font-weight:500;color:#76706a;">(${Number(orders)} order${Number(orders) === 1 ? '' : 's'})</span>` : ''}</p>` : ''}
                  </td>
                </tr>
              </table>

              <p style="margin:0 0 14px;font-size:13px;color:#57534e;line-height:1.6;">${message}</p>
              <p style="margin:0;font-size:13px;color:#57534e;line-height:1.6;">
                Thank you for shopping at the exhibition.
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:0 32px;"><div style="border-top:1px solid #e7e5e1;margin:0;"></div></td>
          </tr>
          <tr>
            <td style="padding:20px 32px 28px;">
              <p style="margin:0 0 6px;font-size:12px;color:#76706a;text-align:center;">&copy; 2026 CBN Coop Seasonal Sales</p>
              <p style="margin:0;font-size:12px;color:#76706a;text-align:center;">
                Need help?&nbsp;
                <a href="mailto:customerservice@cbncoopng.com" style="color:#1d6746;font-weight:600;text-decoration:none;">customerservice@cbncoopng.com</a>
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`
}

export async function sendRaffleWinnerEmail({ to, memberName, memberId, cycleName, amount, orders, note }) {
  const missing = missingMailConfig()
  if (missing.length) {
    const err = new Error(`Email is not configured. Missing ${missing.join(', ')}.`)
    err.code = 'MAIL_NOT_CONFIGURED'
    throw err
  }

  const fromEmail = fromAddress()
  const transporter = createMailTransport()

  await transporter.sendMail({
    from: `CBN Coop Exhibition <${fromEmail}>`,
    to,
    subject: `You won the ${cycleName || 'Coop Exhibition'} raffle`,
    text: raffleWinnerText({ memberName, memberId, cycleName, amount, orders, note }),
    html: raffleWinnerHtml({ memberName, memberId, cycleName, amount, orders, note }),
  })
}
