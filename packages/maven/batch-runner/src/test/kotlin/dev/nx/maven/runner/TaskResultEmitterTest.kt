package dev.nx.maven.runner

import dev.nx.maven.data.TaskResult
import org.junit.jupiter.api.Test
import java.io.ByteArrayOutputStream
import java.io.PrintStream
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class TaskResultEmitterTest {
  @Test
  fun `writes to the stream it was created with after System err is replaced`() {
    val original = System.err
    val nxStderr = ByteArrayOutputStream()
    val emitter = TaskResultEmitter(PrintStream(nxStderr, true))
    val taskOutput = ByteArrayOutputStream()

    System.setErr(PrintStream(taskOutput, true))
    try {
      emitter.emit("app:package", TaskResult.success("app:package", "built", 1, 2))
    } finally {
      System.setErr(original)
    }

    val lines = nxStderr.toString().lines().filter { it.isNotEmpty() }
    assertEquals(1, lines.size)
    assertTrue(lines[0].startsWith("NX_RESULT:{\"task\":\"app:package\""), lines[0])
    assertEquals("", taskOutput.toString())
  }
}
