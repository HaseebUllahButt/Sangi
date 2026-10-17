import { runService } from '../src/service.js'

try {
  process.exitCode = await runService()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
