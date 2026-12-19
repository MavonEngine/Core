import type { Say } from './messages'
import { english } from './messages'
import { escapeHtml } from './pages'
import { RESET_PASSWORD_MINUTES, VERIFY_EMAIL_HOURS } from './protocol'

/** A mail as the mail plugin takes it. By shape, so this plugin works without the mail plugin installed */
export interface MailInput {
  to: string
  subject: string
  text: string
  html: string
  preheader?: string
}

/** What this plugin uses of the mail plugin, `ctx.plugin('@mavonengine/mail')` */
export interface MailLike {
  send(mail: MailInput): Promise<unknown>
}

const BUTTON_STYLE = 'display: inline-block; padding: 12px 22px; background-color: #3b5bdb; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 600;'

function button(url: string, label: string): string {
  return `<p style="margin: 24px 0;"><a href="${escapeHtml(url)}" style="${BUTTON_STYLE}">${escapeHtml(label)}</a></p>`
}

function paragraph(text: string): string {
  return `<p style="margin: 0 0 16px;">${escapeHtml(text)}</p>`
}

/** The link as text too, for mail clients that hide the button */
function fallback(url: string, label: string): string {
  return `<p style="margin: 0 0 16px; font-size: 13px; color: #6b7080;">${escapeHtml(label)} <a href="${escapeHtml(url)}" style="color: #3b5bdb; word-break: break-all;">${escapeHtml(url)}</a></p>`
}

/**
 * The mail with the link to confirm an email. `say` gives the plugin's texts in the language of whoever it is for,
 * English by default
 */
export function verifyEmailMail(to: string, name: string, url: string, appName?: string, say: Say = english): MailInput {
  const hello = say('mail.greeting', { name })
  const ask = appName
    ? say('mail.verify.askFor', { email: to, appName })
    : say('mail.verify.ask', { email: to })
  const expiry = say('mail.verify.expiry', { hours: VERIFY_EMAIL_HOURS })
  return {
    to,
    subject: say('mail.verify.subject'),
    preheader: ask,
    text: `${hello}\n\n${ask}\n\n${url}\n\n${expiry}`,
    html: paragraph(hello) + paragraph(ask) + button(url, say('mail.verify.button')) + fallback(url, say('mail.openLink')) + paragraph(expiry),
  }
}

/** The mail with the link to reset a password, see `verifyEmailMail()` */
export function resetPasswordMail(to: string, name: string, url: string, appName?: string, say: Say = english): MailInput {
  const hello = say('mail.greeting', { name })
  const ask = appName
    ? say('mail.reset.askFor', { name, appName })
    : say('mail.reset.ask', { name })
  const expiry = say('mail.reset.expiry', { minutes: RESET_PASSWORD_MINUTES })
  return {
    to,
    subject: say('mail.reset.subject'),
    preheader: say('mail.reset.preheader'),
    text: `${hello}\n\n${ask}\n\n${url}\n\n${expiry}`,
    html: paragraph(hello) + paragraph(ask) + button(url, say('mail.reset.button')) + fallback(url, say('mail.openLink')) + paragraph(expiry),
  }
}
