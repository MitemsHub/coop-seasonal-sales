// scripts/update-supabase-email-templates.mjs
// Push the five member auth email templates to the hosted Supabase project,
// one body per flow, so the flows cannot drift apart again:
//
//   Magic link / OTP      docs/otp-email-template.html
//   Confirm sign-up       docs/confirm-signup-template.html
//   Reset password        docs/otp-email-template.html   (same card as magic link)
//   Invite user           docs/invite-user-template.html
//   Change email address  docs/change-email-template.html
//
// Every one carries the same subject ("Your CBN Coop verification code"), a
// single {{ .Token }} code and the "This code expires after 1 hour" line, which
// only stays true while mailer_otp_exp is 3600. The script reads that value
// first and refuses to push code copy under a different expiry.
//
// Needs a Supabase personal access token (dashboard → Account → Access tokens),
// in .env.local as SUPABASE_ACCESS_TOKEN=... or in the shell environment.
// A fine-grained token needs auth_config_read + auth_config_write.
//
//   node scripts/update-supabase-email-templates.mjs --dry-run   # validate + show what would be sent
//   node scripts/update-supabase-email-templates.mjs             # PATCH, then read every key back
import dotenv from 'dotenv'
dotenv.config({ path: '.env.local' })
import fs from 'node:fs'

const SUBJECT = 'Your CBN Coop verification code'
const EXPIRY_COPY = 'This code expires after 1 hour'
const OTP_EXPECTED_SECONDS = 3600
const OTP_EXPECTED_LENGTH = 6
const DRY = process.argv.includes('--dry-run')

// flow label, body file, and the auth-config keys it maps to
const TEMPLATES = [
  {
    flow: 'Magic link / OTP',
    body: 'docs/otp-email-template.html',
    subjectKey: 'mailer_subjects_magic_link',
    contentKey: 'mailer_templates_magic_link_content',
  },
  {
    flow: 'Confirm sign-up',
    body: 'docs/confirm-signup-template.html',
    subjectKey: 'mailer_subjects_confirmation',
    contentKey: 'mailer_templates_confirmation_content',
  },
  {
    flow: 'Reset password',
    body: 'docs/otp-email-template.html',
    subjectKey: 'mailer_subjects_recovery',
    contentKey: 'mailer_templates_recovery_content',
  },
  {
    flow: 'Invite user',
    body: 'docs/invite-user-template.html',
    subjectKey: 'mailer_subjects_invite',
    contentKey: 'mailer_templates_invite_content',
  },
  {
    flow: 'Change email address',
    body: 'docs/change-email-template.html',
    subjectKey: 'mailer_subjects_email_change',
    contentKey: 'mailer_templates_email_change_content',
  },
]

// The docs files are checked out with CRLF on Windows and a leading blank line is
// harmless in the dashboard editor but pointless in the template. Normalise to
// LF and strip the surrounding blank lines so the pushed body is the same text
// the dashboard holds, whatever the checkout looks like.
const readBody = (file) =>
  fs
    .readFileSync(file, 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .trimEnd()

// Validate everything before any network call: one bad file must not half-push.
const problems = []
const bodies = new Map()
for (const template of TEMPLATES) {
  if (!fs.existsSync(template.body)) {
    problems.push(`${template.flow}: ${template.body} does not exist`)
    continue
  }
  if (!bodies.has(template.body)) bodies.set(template.body, readBody(template.body))
  const html = bodies.get(template.body)
  if (!html.includes('{{ .Token }}')) problems.push(`${template.flow}: ${template.body} has no {{ .Token }}`)
  if (/ConfirmationURL|TokenHash/.test(html)) {
    problems.push(`${template.flow}: ${template.body} still links out (ConfirmationURL/TokenHash) — that turns the mail back into a link`)
  }
  if (!html.includes(EXPIRY_COPY)) problems.push(`${template.flow}: ${template.body} is missing "${EXPIRY_COPY}"`)
}
if (problems.length) {
  console.error('Refusing to push — fix these first:\n' + problems.map((p) => `  - ${p}`).join('\n'))
  process.exit(1)
}

const url = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
const ref = url.replace(/^https?:\/\//, '').split('.')[0]
if (!ref) throw new Error('NEXT_PUBLIC_SUPABASE_URL is missing, so the project ref is unknown')

const payload = {}
for (const template of TEMPLATES) {
  payload[template.subjectKey] = SUBJECT
  payload[template.contentKey] = bodies.get(template.body)
}

console.log(`project: ${ref}`)
console.log(`subject: "${SUBJECT}" for all ${TEMPLATES.length} templates`)
for (const template of TEMPLATES) {
  console.log(`  ${template.flow.padEnd(20)} ${bodies.get(template.body).length.toString().padStart(5)} chars  <- ${template.body}`)
}

if (DRY) {
  console.log('\nDRY RUN — validated, nothing sent. Payload keys:')
  for (const key of Object.keys(payload)) {
    console.log(`  ${key}: ${typeof payload[key] === 'number' ? payload[key] : `${String(payload[key]).length} chars`}`)
  }
  process.exit(0)
}

const token = process.env.SUPABASE_ACCESS_TOKEN
if (!token) {
  console.error(
    '\nSUPABASE_ACCESS_TOKEN is not set.\n' +
      'Create one at https://supabase.com/dashboard/account/tokens, then add this line to .env.local:\n' +
      '  SUPABASE_ACCESS_TOKEN=...\n' +
      'and run this script again.',
  )
  process.exit(1)
}

const endpoint = `https://api.supabase.com/v1/projects/${ref}/config/auth`
const authHeaders = { Authorization: `Bearer ${token}` }

const before = await fetch(endpoint, { headers: authHeaders })
if (!before.ok) {
  console.error(`could not read the auth config (${before.status}) — nothing was written`)
  console.error((await before.text()).slice(0, 800))
  process.exit(1)
}
const beforeConfig = await before.json()

// The template says "1 hour"; pushing that copy under another expiry is exactly
// the drift this script exists to prevent.
const expiryProblems = []
if (beforeConfig.mailer_otp_exp !== OTP_EXPECTED_SECONDS) {
  expiryProblems.push(`mailer_otp_exp is ${beforeConfig.mailer_otp_exp}, not ${OTP_EXPECTED_SECONDS}`)
}
if (beforeConfig.mailer_otp_length !== OTP_EXPECTED_LENGTH) {
  expiryProblems.push(`mailer_otp_length is ${beforeConfig.mailer_otp_length}, not ${OTP_EXPECTED_LENGTH}`)
}
if (expiryProblems.length) {
  console.error(
    'Refusing to push — the code copy would be wrong:\n' +
      expiryProblems.map((p) => `  - ${p}`).join('\n') +
      `\nSet the OTP expiry and length to match "${EXPIRY_COPY}" (or update the template copy) first.`,
  )
  process.exit(1)
}

const patch = await fetch(endpoint, {
  method: 'PATCH',
  headers: { ...authHeaders, 'Content-Type': 'application/json' },
  body: JSON.stringify(payload),
})
const patchBody = await patch.text()
console.log(`\nPATCH ${endpoint} -> ${patch.status}`)
if (!patch.ok) {
  console.error(patchBody.slice(0, 800))
  process.exit(1)
}

const check = await fetch(endpoint, { headers: authHeaders })
if (!check.ok) {
  console.error(`could not read the config back (${check.status}) — the write may still have applied`)
  process.exit(1)
}
const config = await check.json()

console.log('\nread back:')
const mismatches = []
for (const template of TEMPLATES) {
  const sent = bodies.get(template.body)
  const subject = config[template.subjectKey]
  const content = typeof config[template.contentKey] === 'string' ? config[template.contentKey] : ''
  const sameBody = content.trim() === sent.trim()
  console.log(
    `  ${template.flow.padEnd(20)} subject: ${JSON.stringify(subject ?? null)}` +
      ` | ${content.length} chars` +
      `${content.includes('{{ .Token }}') ? ', has {{ .Token }}' : ', NO {{ .Token }}'}` +
      `${content.includes('ConfirmationURL') ? ', HAS ConfirmationURL (bad)' : ''}` +
      `${sameBody ? ', matches ' + template.body : ', DIFFERS from ' + template.body}`,
  )
  if (subject !== SUBJECT) mismatches.push(`${template.flow}: subject is ${JSON.stringify(subject ?? null)}`)
  if (!sameBody) mismatches.push(`${template.flow}: body differs from ${template.body} after the write`)
}

console.log(`  mailer_otp_exp: ${config.mailer_otp_exp}s, mailer_otp_length: ${config.mailer_otp_length}`)

if (mismatches.length) {
  console.error('\nthe write did not land as expected:\n' + mismatches.map((m) => `  - ${m}`).join('\n'))
  process.exit(1)
}
console.log('\nall five templates are aligned.')
