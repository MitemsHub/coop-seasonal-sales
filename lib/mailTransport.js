// lib/mailTransport.js
// The coop's one SMTP configuration.
//
// Vendor login mail and the exhibition reminders both leave through the same
// HostGator mailbox, so host/port/secure/from are read once here instead of in
// each mailer. Anything that sends mail imports this; nothing else re-reads the
// SMTP_* variables.
import nodemailer from 'nodemailer'

const REQUIRED = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS']

export function missingMailConfig() {
  return REQUIRED.filter((name) => !String(process.env[name] || '').trim())
}

export function isMailConfigured() {
  return missingMailConfig().length === 0
}

/** The address every coop email is sent from. */
export function fromAddress() {
  return process.env.SMTP_FROM || process.env.SMTP_USER
}

export function createMailTransport() {
  const port = Number(process.env.SMTP_PORT)
  const secure = String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || port === 465
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  })
}
