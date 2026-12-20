/**
 * What the plugin says to players, in English: the errors its routes answer with, its mails and its pages. Registered
 * as the plugin's translations (`ctx.translations()`), so a project changes a text or adds a language in its
 * `locales/<locale>.json`, under `@mavonengine/auth:<key>`:
 *
 * ```json
 * { "@mavonengine/auth:error.usernameTaken": "Der Name ist schon vergeben" }
 * ```
 *
 * `{name}` is filled in. `{ one, other }` are the forms for one and for several of `{count}`.
 */

/** A text, or its forms by how many `{count}` is */
type Text = string | { one: string, other: string }

export const ERRORS = {
  invalidEmail: 'That is no email address',
  invalidUsername: 'A username is 3 to 32 letters, digits, "_", "." or "-"',
  passwordTooShort: 'A password has at least {min} characters',
  passwordTooLong: 'A password has at most {max} characters',
  passwordsDiffer: 'The two passwords are not the same',
  usernameTaken: 'That username is taken',
  emailTaken: 'That email is in use',
  wrongCredentials: 'Wrong username or password',
  wrongPassword: 'The current password is wrong',
  noPassword: 'This account logs in without a password',
  notLoggedIn: 'Not logged in, or the session ran out',
  accountDisabled: 'This account is disabled',
  registrationOff: 'Registration is turned off on this server',
  guestsOff: 'Guests are turned off on this server',
  guestEmail: 'Register to give the account an email',
  noEmail: 'This account has no email',
  emailAlreadyVerified: 'This email is confirmed already',
  linkGone: 'This link doesn\'t work any more: it ran out, was used already, or a newer one was mailed. Ask for a new one in the game.',
  providerLinked: 'This {provider} user is already linked to another account',
  noAccountToLink: 'There is no account to link to',
  noSuchAccount: 'There is no such account',
  tooManyLogins: {
    one: 'Too many failed logins, try again in {count} minute',
    other: 'Too many failed logins, try again in {count} minutes',
  },
  tooManyGuests: {
    one: 'Too many guests from this address, try again in {count} minute',
    other: 'Too many guests from this address, try again in {count} minutes',
  },
  tooManyResets: {
    one: 'Too many password resets asked for, try again in {count} minute',
    other: 'Too many password resets asked for, try again in {count} minutes',
  },
  verificationSentRecently: {
    one: 'A confirmation mail went out a moment ago, ask again in {count} minute',
    other: 'A confirmation mail went out a moment ago, ask again in {count} minutes',
  },
  failed: 'Something went wrong',
} satisfies Record<string, Text>

/**
 * Why a route turned a request down, as its answer's `code` says next to the text: what a game checks to react to
 * one, whatever language the text is in
 */
export type AuthErrorCode = keyof typeof ERRORS

export const MESSAGES = {
  error: ERRORS,
  mail: {
    greeting: 'Hi {name},',
    openLink: 'Or open this link:',
    verify: {
      subject: 'Confirm your email address',
      ask: 'Please confirm that {email} is your email address.',
      askFor: 'Please confirm that {email} is your email address for {appName}.',
      button: 'Confirm my email',
      expiry: 'The link works for {hours} hours. If you didn\'t make this account, you can ignore this mail.',
    },
    reset: {
      subject: 'Reset your password',
      preheader: 'Choose a new password',
      ask: 'Someone asked to reset the password of your account {name}. Choose a new one with this link.',
      askFor: 'Someone asked to reset the password of your account {name} on {appName}. Choose a new one with this link.',
      button: 'Choose a new password',
      expiry: 'The link works for {minutes} minutes, once. If it wasn\'t you, ignore this mail: your password stays as it is.',
    },
  },
  page: {
    verify: {
      title: 'Confirm your email',
      ask: 'Confirm that {email} is your email address.',
      button: 'Confirm my email',
      doneTitle: 'Email confirmed',
      done: 'Thanks, {email} is confirmed. You can close this page and go back to the game.',
    },
    reset: {
      title: 'Reset your password',
      ask: 'Choose a new password. You will be logged out everywhere else.',
      password: 'New password',
      confirm: 'Once more',
      button: 'Set the password',
      doneTitle: 'Password changed',
      done: 'Your password is changed, and you are logged out everywhere. Go back to the game and log in with it.',
    },
  },
}

export type MessageParams = Record<string, string | number | undefined>

/** One of the plugin's texts in a language: `say('mail.verify.subject')`, `say('error.tooManyLogins', { count: 3 })` */
export type Say = (key: string, params?: MessageParams) => string

const PLACEHOLDER_RE = /\{(\w+)\}/g

/** The English text of `key`, for a core without translations (before 0.0.32) and for the log */
export const english: Say = (key, params = {}) => {
  let found: unknown = MESSAGES
  for (const part of key.split('.'))
    found = (found as Record<string, unknown> | undefined)?.[part]

  const text = typeof found === 'string'
    ? found
    : found && typeof found === 'object'
      ? (found as { one: string, other: string })[params.count === 1
          ? 'one'
          : 'other']
      : undefined
  if (typeof text !== 'string')
    return key

  return text.replace(PLACEHOLDER_RE, (placeholder, name: string) => params[name] === undefined
    ? placeholder
    : String(params[name]))
}
