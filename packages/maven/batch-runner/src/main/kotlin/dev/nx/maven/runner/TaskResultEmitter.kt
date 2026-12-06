package dev.nx.maven.runner

import com.google.gson.Gson
import dev.nx.maven.data.TaskResult
import java.io.PrintStream

/**
 * Writes task results as `NX_RESULT:{...}` lines for the Nx batch executor to read.
 *
 * The stream is fixed at construction: the Maven 3 adapter replaces `System.err` for the whole
 * JVM while a Maven invocation runs, and a result written there is lost to Nx.
 */
class TaskResultEmitter(private val out: PrintStream) {
  private val gson = Gson()

  fun emit(taskId: String, result: TaskResult) {
    val resultData = mapOf(
      "task" to taskId,
      "result" to mapOf(
        "success" to result.success,
        "status" to result.status,
        "terminalOutput" to result.terminalOutput,
        "startTime" to result.startTime,
        "endTime" to result.endTime
      )
    )
    val json = gson.toJson(resultData)
    synchronized(out) {
      out.println("NX_RESULT:$json")
      out.flush()
    }
  }
}
