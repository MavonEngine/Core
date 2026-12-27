/**
 * The engine's error pages. Kept as strings, because the game server is bundled into one file and may run without
 * node_modules. `mavonengine asset:publish @mavonengine/core` writes them into the project to change
 */

/** The logo of https://mavonengine.com, 144×144 */
export const LOGO_DATA_URI = 'data:image/webp;base64,UklGRhIOAABXRUJQVlA4IAYOAABQNwCdASqQAJAAPmEqkUYkIqGjKfhbkIAMCWIGepymTkl8ygbt/t+FtrTzXXzv936xP0N7BXjL+tf+hf8H1IebF6N/9n6jv/Q6jz0Huk0/sf/P9Hz//9m9ebGYr3R4v89yJf2x/sv7d42vjbwAvx3+W/437S+SQAF+df1TiR8QDg+6Anix55nqX9n/gL/Wb/fdlk7kFdE4Czzlw8IaWlyzma3XsS6jCZbyYM/phsPYc+DifgLKEFU6YGtMJBNdJbiTLg23ZiJBJ3VJmUcCQZ4CfeN/6uD0uJs8F3BlytoYwUHyDJTx9vEizrMyXQK6UfcjBR4GPCuwh1hEzJYqid1UoaAmLPU3pDytm53//TkxElO4i9YI9Qe3o8P0rbnnwykQQQeGkheBlg1T1wHhLSgYtZJ3Dd4ctVG9jg0J+8XXPMXvpBnO/L6grOippJKy+LQ8fCeaSMxvYA12h7bSb3dFGDHKrlDKYaGpU2TO85PSSPeiW304BiZrO6MbJL9kNcaih3Syc/fofR6qutrwUv1bmF/0g0rCMQVAXpxsPiGeDqVhF2/34rN3Un7qte4FTF/d1bkqPW0atYdikp/rECDfKpJgAP77bfq/f7uxz/EPnx2VlpU/oAZOI0DAOGO6YHYhCbiVmKkAO0/ihS9mXW5dqWsPnV8X1PGNcT4dxSsb2w3O/MhYMZU8LHYr2vg0KG1xOdbciaJAD62HwrgfwUs3I6xLDbVKv8c/8PJjEEU9VDD9kR3an2+HN19WRqLcGdKrTePbbOMfmXkugDZDnYmP+0HmMumxtsmwTQCU5hk86Y4zYq2mc/jWM5Id213dhwbYcCKdC3R30CpiB1ZBuMGhKWKtVJgiHHtxQ5H8HkAq4O1DVPRPShW0s9khTNNhSBYRHJDMptYWBfsr15JXxyiy+hRsAUA7ybUn4bJDMvAoZdMBAIrv0otD3njGXfytimAdWjFRKOcw02aBAc32HfOxy4uvsxA0+AyZeVTf1OXX9mSgtRP1ms57zMxtCDy+5vbGWqUUPvew0m3Mn9zQY0KR0ZYGv24cUC5Z5XwpipO3NhkP71WeMEepq00Xgy3rjeESKmQGlWzSS9z5bI20V0zlUetw32CJ++sFPMdWp45zhzrhO9/2/mc9xrODA+aL1MOcrfFP7KThwkPVwYnIQ4u48OMECW9SB4Rl4CQj7sWt8OYKoNDgZ5kk3Jvh/FYyMjB72UvUnbYEwj5cIul44pD2yLvGIhUBF1M3VGDIfdEr9tpAhCIdjmWOzAB+JwLUCLyhcUCUDqY+iYhQOKC4V71q3q6OIKdMCBIeLFsXxrWN+Ch5+aE1X5MacJYBLASisEbZhh17Y9T2dy8bZgPGNM5/PXcB3W/wmBy2gFKhq7CSIXniewSEEoXFuxlbdSUMPRzEjVhezcr0/bR2kO6GRlw/h8A3bPlmTzV9xZrEUTcGfbtA54CISV4mlB4LF0xBH9be7tVMxAolFntvHcIGIjop9e8+2U4G1stsvD4QZxmzrvufgor2DaKwqK2ItMMnrLRDK/K4mOSlQHoEznzA6LevAcc4qxs9r2aQcWSkbspCo8kRc6886/Kng/WEi1Iz13FD0TgFbZkSGsFbHGty41n8Hd/Z/pstcW7BlbqPx4KdZnU7REXrb+EBXyPpQu7JJXAGKBPe848gBYrXTS3ETrveRlWODfx3cYU/s/VFBl1tWJqhsTf3RHAIfaAyu5I5lmo9nJGBwqv+kEq7mATA+hY30fE+uDy7ZuRXCEEX9weCe4RyGDd5KJCTX1dzZOvdRyUfhLbLbsqgCn+qUkyNLOs3F5iRrMY5ngtto433G8Ro0hxM7cSsigN/cs5BIwxsHVMEzuX/V5DMMzkRIKAATgLCSD3ebuVC4xzfWUUJSVvV1q9eIkq5SieBbNHDzyMhbAsBPGH6JjhPYgbTKvoj85oeItdhXizfjtcYTXRF3pQ5Fx/qWeD/vAZXM9r1fiKFP0Gq56AH3uWhq133Quv8OlbXVPiNrXYbte6GjnwGiJyWVYo4NxVFc1UnJnpo8uV+9R6hAl2suJADWdoG21G7d0ZDWG+aaUSeobLhrQGqmlN249XGtwJsKeUNzfA285aFNKHGaGn7sAuaOBiNdpYSwPBg7ElVG+zFDoyq78AvGHXpo88OUW/kiPWnSDKG32CkmGXpxiH1Rvo7TlKQ2KZwnIw33tFYncGdOMGqdlYJ1BvEa4gBoZ4Fe1fBF94v7IxVqEzs6G4itqqMpfds5VDAasv47ZtxB+NQ7lE7ZJiUKMJe+lcF+PfZfM6rS5TT0IKlZoidYwzoJQxX5hB7eJy2K82bRcWHFqp37FyILsEmQZzET8zxWIkSmEQVAcupyZhOVDlmZ1QPo0Rc7+DcEOnyCpLDP5Zc+ljgDSdKFKNhD989X2EFdlOYgWB/DFcq+jf9PKWAJCRC6JHoDSbEEW7yncxwlJew5v3378IGSeMIO+cHSQJz7EOM5hDtQa0PRjqO3f2RERBwzlW/KledEBdIXL0CZ/A3KSt7cAi8JPY1vCwkg4csByO9MppuatyBaumuP+XzrU70DOi4w7J9lvZ/p3O8nHr5vWNSkYwp4mzm69JAUBKz7zaA+jDs1C9KLJPffLCO//idDylaTW/aY98y5jd+hhgaLhPPeDgV3Gw4cA/UVBrj1LLZX4giT7aZoTM2ISRS3ujR8KeLUFktU9LOFXR2D/EDRkwxiLUcKuRxtsLFPnxpsJ8x0jyUxzKsG4ee261+xZPmU1qzbVU0nuxEY3mWLJWIjmcL649eRnKEjLoLz19u5wykoxSnuCn2J1BjmOD0V1vkZHFaKt5G/8fxRtmjixEGwz3fEClM+HwfOr+un3mLcPumgjE39FJ6nsW5mZ3DIpLfXJt724371tZib/Ygb7KN9MfxIm9xczJqy+h7IAmYzj4GGPrhtKXu2m+Zly70Ie+5QLGvZFIJFpCLUqTUc8uAePiOlzEBWPfB7UyI8FaTPHxdhycq4IECXwHlv9M8WLU/k+mdea1yNPyzw4I0xoO+KRo8zFHawMVdccvUNuflnvni/gG6wCmRWFbMFVlLxAz+TYUufKkJvC/LkLjy6VcEUrUim7jtw3jO5vNtuIZvPDyEAoY8mJsC3QheYX9lcNfcI92saR93Q3H7m3uWxH56PTOWEbAZxU33ddgR3/c956BPkhIfpUzbOzY4etomXfJQ9AIRn4Lq2l/54iHLY39ZzusXyaIfsCSftEvfkuw4v20nKDXcgg7ix3hdyaVDcmLKdSIN0NpKSUpNTbrKcUMT2E//C3etLbQl/4DX5scFj69VTNnmKooqRNt3A04iU/6R0undMuN7naz92PUxHeX+69pmKUbzqdN82m3MvWwEwgR4TaDXsTClSZQEa+g6Xg9E85K4IQ0lxklwR47hkS0yHKErcuMqGSrb6prUFz1svaLWeNTyKYSFYsJKoSqB0CLWczhKjFhDPhG/Ain2ehGmRsY4NddE/0b+gDJ3fK+JNLavdngdj0L3zvCpEklxO1L0IcOXMfjP0Ch3XWZPdpz8g+H0RwI6alf3TK+bpqNxVh+2M49mllR5x8s776NVFRzSYsUbIBt7ZwvD5kt/Dih4o9ySTEChctw5vDF547AsYuYtKQqIITVe2CTtdAv+XJRUIO8i8XA/ci4DSRXC/brYTzKXUUYXimUGR3u+CGNgt31gAuf0b3vuy0lIkmlZ/RFgtIflKkj2LzZXf0hdFK2KzX7v3Iqu9wK/7zn52tG7VuSz0Y2SFpn5alCmmnKXLQ+mLeKIHrYPnlLnklGG00t83O3GlPSlj0wgbn7zzoiuPW5YcTMAcjyLLtOlnDuQmzdeLjk06JT7tW/O7Q2XcPjEk8qwVoV+F9NAEtYlNMAIp2y5BAprSLJ6gnBW2aYJk9vvc6l3quJ8JLHKYNFRhjohLah8aACDLncsstXZjXepVwz/SwonSaw6zW9VwDyGJnKjQKOu1tZodL78s9FGeWxL7fCW4GeXfO9ted7+6wDinr+lbxbEIfZEYVWE42YkdmkHFOqqSTgxHMu7xPfQkHIGWrG7pW6tGS/uOzRcPLzRqKz2nJPDhZ2Aug1jk+12q5tE9GlBms5c71sBJCPEPv3eVqpyhxvX78nipAlaUxFp32KamnDqD5V71VymkeBYJqRc7A+/pdXJWX0jvrNZCpC+11XZuogfgqA1HTeOZKJSvATBcxr/332lj56LRtjjk+aeG+8KGFmCO1HVXhiJSz1ct2iqf/nXQmakdayxnFyI2xVdVrhGn9VbtamTqmUHSIdDpRb7Q6Rqv3N8DHmiPhSnermfU90JufvfQ1mos0qzBOOn3afatu9KXe2N1RC7isZIadrkVmZREzU7SjtACtm74DR5cvM9OnMJA4tXJjGwIAPb43UnCom9HKrX8JdPHcRkC2R26th5It4ka1ETvILb8uQ3VwAes8ILvg/ceNkCzM0vaJmK4SEOXdZGRqJkVaMS2fWxpiVmH3EABTbSSfFD7J6WaY7HXIg9u59l5us3/5/i8MRlSExiY5NyDiFal7uk7PFJGpPl4G3Fw0qCIAC9Wh2CBHfJ1+ST3gN2/dIpsxhZQcoL8Fpj2rfWv9mjQ82rTdLL9wvew3AEJ+DD4wLvx6arT4L6HDVdUkw7mpeXTU9iIJuUSvnZjS55j4DkMN/AlwYuxDbJ30O0vEb/l8oX75FgLXkJvtlGQAlI+qID4g8RzAJOx1QEpLvUp6O1pUGheS8/NTug/u88EQAuvGYulyl5HeeGz/kYOeT09wxsgAAAAA=='

interface ErrorPageText {
  title: string
  text: string
  /** Shows what went wrong, which is only filled in outside production */
  details?: boolean
}

function errorPage({ title, text, details }: ErrorPageText): string {
  return `<!doctype html>
<!--
  Change this page in your project after \`npx mavonengine asset:publish @mavonengine/core\`: the copy in
  resources/@mavonengine/core/errors/ is used from then on. A file there named after another status, like 400.html,
  is the page for that one.

  {{ name }} is filled in, escaped. What there is:
    status   the HTTP status, e.g. 404
    message  what the status means, e.g. Not Found
    reason   why, for some errors, e.g. that there were too many failed logins
    path     the path that was asked for
    appName  the game's name, "appName" in mavonengine.json
    homeUrl  the game's page, empty when this server doesn't serve the game
    logo     the MavonEngine logo, for an <img>'s src
    error    the error with its stack. Always empty in production
-->
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex">
    <title>${title}</title>
    <style>
      :root { color-scheme: dark; }
      * { box-sizing: border-box; }
      body {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        min-height: 100vh;
        margin: 0;
        padding: 32px 16px;
        background: #0b1120;
        color: #e6edf7;
        font: 16px/1.6 system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
        text-align: center;
      }
      img { border-radius: 24px; }
      .status { margin: 24px 0 0; color: #4fd6d9; font-size: 18px; font-weight: 600; }
      h1 { margin: 4px 0 8px; font-size: 32px; line-height: 1.2; }
      p { max-width: 480px; margin: 0 auto; color: #a3b1c6; }
      .reason { margin-top: 8px; font-size: 14px; }
      .reason:empty { display: none; }
      nav { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px 24px; margin-top: 32px; }
      a { color: #4fd6d9; }
      a[href=""] { display: none; }
      a:hover { color: #e6edf7; }
      pre {
        max-width: 100%;
        margin: 32px 0 0;
        padding: 16px;
        overflow: auto;
        border-radius: 8px;
        background: #151e33;
        font-size: 13px;
        text-align: left;
      }
      pre:empty { display: none; }
    </style>
  </head>
  <body>
    <main>
      <img src="{{ logo }}" width="144" height="144" alt="MavonEngine">
      <div class="status">{{ status }}</div>
      <h1>${title}</h1>
      <p>${text}</p>
      <p class="reason">{{ reason }}</p>
      <nav>
        <a href="{{ homeUrl }}">Back to the game</a>
        <a href="https://mavonengine.com/getting-started">Documentation</a>
        <a href="https://mavonengine.com/">MavonEngine</a>
      </nav>
    </main>${details
      ? '\n    <pre>{{ error }}</pre>'
      : ''}
  </body>
</html>
`
}

/** The pages the engine has, by status. A project can have one for any other status */
export const ERROR_TEMPLATES: Record<number, string> = {
  401: errorPage({
    title: 'Login required',
    text: 'This page is only for people with a login. Reload it to log in.',
  }),
  403: errorPage({
    title: 'No access',
    text: 'You aren\'t allowed to see this page.',
  }),
  404: errorPage({
    title: 'Page not found',
    text: 'There is nothing at this address. The link may be old or mistyped.',
  }),
  429: errorPage({
    title: 'Too many requests',
    text: 'Wait a few minutes, then try again.',
  }),
  500: errorPage({
    title: 'Something went wrong',
    text: 'The server ran into an error and couldn\'t show this page. Try again in a moment.',
    details: true,
  }),
  503: errorPage({
    title: 'The game isn\'t available',
    text: 'The server is running, but it has no game to show yet. Try again in a moment.',
  }),
}
