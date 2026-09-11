export function log(...args) {
  console.log(new Date().toISOString(), ...args)
}

export function scoped(tag) {
  return (...args) => log(`[${tag}]`, ...args)
}
