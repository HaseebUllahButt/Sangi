export function log(...args) {
  console.log(new Date().toISOString(), ...args)
}

export function scoped(tag) {
  return (...args) => log(`[${tag}]`, ...args)
}

// libsignal writes these session records directly to the console. They
// contain private keys and bypass the logger passed to Baileys.
export function protectSignalLogs(logger = console) {
  const privateInfo = new Set(['Closing session:', 'Opening session:', 'Removing old closed session:'])
  const info = logger.info.bind(logger)
  const warn = logger.warn.bind(logger)
  logger.info = (message, ...args) => {
    if (!privateInfo.has(message)) info(message, ...args)
  }
  logger.warn = (message, ...args) => {
    if (message === 'Session already closed') warn(message)
    else warn(message, ...args)
  }
}
