package dev.nx.gradle.utils

import dev.nx.gradle.data.Dependency
import dev.nx.gradle.data.DependsOnEntry
import dev.nx.gradle.data.ExternalNode
import groovy.lang.Closure
import java.io.File
import kotlin.io.path.Path
import org.gradle.api.Project
import org.gradle.api.Task
import org.gradle.api.internal.tasks.TaskDependencyContainer
import org.gradle.testfixtures.ProjectBuilder
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Nested
import org.junit.jupiter.api.Test

class ProcessTaskUtilsTest {

  private val project = ProjectBuilder.builder().build()
  private val logger = project.logger

  @BeforeEach
  fun clearCache() {
    // Clear the thread-local cache to prevent interference between tests
    taskDependencyCache.get().clear()
  }

  @Test
  fun `test replaceRootInPath`() {
    val path = Path("home", "user", "workspace", "project", "src", "main", "java").toString()
    val projectRoot = Path("home", "user", "workspace", "project").toString()
    val workspaceRoot = Path("home", "user", "workspace").toString()

    assertEquals("{projectRoot}/src/main/java", replaceRootInPath(path, projectRoot, workspaceRoot))
    assertEquals(
        "{workspaceRoot}/project/src/main/java",
        replaceRootInPath(path, Path("other", "path").toString(), workspaceRoot))
    assertNull(replaceRootInPath(Path("external", "other").toString(), projectRoot, workspaceRoot))
  }

  @Test
  fun `replaceRootInPath uses forward slashes for Windows paths`() {
    fun native(vararg parts: String) = parts.joinToString(File.separator)
    val projectRoot = native("C:", "ws", "apps", "my-app")
    val workspaceRoot = native("C:", "ws")
    val otherRoot = native("D:", "other")

    assertEquals(
        "{projectRoot}/src/main/java",
        replaceRootInPath(
            native("C:", "ws", "apps", "my-app", "src", "main", "java"),
            projectRoot,
            workspaceRoot))
    assertEquals(
        "{projectRoot}/src/main/java/**/*",
        replaceRootInPath(
                native("C:", "ws", "apps", "my-app", "src", "main", "java"),
                projectRoot,
                workspaceRoot)
            ?.plus("/**/*"))
    assertEquals(
        "{workspaceRoot}/tmp/apps/my-app/classes/java/main",
        replaceRootInPath(
            native("C:", "ws", "tmp", "apps", "my-app", "classes", "java", "main"),
            projectRoot,
            workspaceRoot))
    assertEquals(
        "{workspaceRoot}/gradle/wrapper/gradle-wrapper.jar",
        replaceRootInPath(
            native("C:", "ws", "gradle", "wrapper", "gradle-wrapper.jar"),
            otherRoot,
            workspaceRoot))
    assertEquals("{projectRoot}", replaceRootInPath(projectRoot, projectRoot, workspaceRoot))
    assertEquals("{workspaceRoot}", replaceRootInPath(workspaceRoot, otherRoot, workspaceRoot))
    assertNull(replaceRootInPath(native("D:", "external", "lib.jar"), projectRoot, workspaceRoot))
  }

  @Test
  fun `gradle fileset paths use forward slashes for Windows relative paths`() {
    val tempDir =
        File.createTempFile("workspace", "").apply {
          delete()
          mkdirs()
        }

    try {
      val gradleWrapperDir = File(tempDir, "gradle/wrapper")
      gradleWrapperDir.mkdirs()
      File(gradleWrapperDir, "gradle-wrapper.jar").writeBytes(ByteArray(0))
      File(tempDir, "gradle.properties").writeText("org.gradle.jvmargs=-Xmx2g")

      val result = getGradleFilesInputs(tempDir.path)

      assertTrue(
          result.contains("{workspaceRoot}/gradle/wrapper/gradle-wrapper.jar"),
          "Expected forward-slash gradle-wrapper.jar path in $result")
      assertTrue(
          result.contains("{workspaceRoot}/gradle.properties"),
          "Expected forward-slash gradle.properties path in $result")
      assertTrue(
          result.none { it.contains('\\') },
          "Gradle fileset paths must not use backslashes, got $result")
    } finally {
      tempDir.deleteRecursively()
    }
  }

  @Test
  fun `test getGradlewCommand`() {
    val command = getGradlewCommand()
    assertTrue(command.contains("gradlew"))
  }

  @Test
  fun `test getMetadata`() {
    val metadata = getMetadata("Compile Java", ":project", "compileJava")
    assertEquals("Compile Java", metadata["description"])
    assertEquals("gradle", (metadata["technologies"] as Array<*>)[0])
  }

  @Test
  fun `test getExternalDepFromInputFile valid path`() {
    val externalNodes = mutableMapOf<String, ExternalNode>()
    val path = "org/apache/commons/commons-lang3/3.13.0/hash/commons-lang3-3.13.0.jar"

    val key = getExternalDepFromInputFile(path, externalNodes, logger)

    assertEquals("gradle:commons-lang3-3.13.0", key)
    assertTrue(externalNodes.containsKey("gradle:commons-lang3-3.13.0"))
  }

  @Test
  fun `test getExternalDepFromInputFile invalid path`() {
    val externalNodes = mutableMapOf<String, ExternalNode>()
    val key = getExternalDepFromInputFile("invalid/path.jar", externalNodes, logger)

    assertNull(key)
    assertTrue(externalNodes.isEmpty())
  }

  @Test
  fun `test getDependsOnForTask with direct dependsOn same project returns null`() {
    val project = ProjectBuilder.builder().withName("myApp").build()
    // Create a build file so the task dependencies are properly detected
    val buildFile = java.io.File(project.projectDir, "build.gradle")
    buildFile.writeText("// test build file")

    val taskA = project.tasks.register("taskA").get()
    val taskB = project.tasks.register("taskB").get()

    taskA.dependsOn(taskB)

    val dependencies = mutableSetOf<Dependency>()
    val dependsOn = getDependsOnForTask(null, taskA, dependencies)

    // Same-project dependencies use object format without projects field
    assertNotNull(dependsOn, "Same-project dependsOn should be present")
    assertEquals(1, dependsOn!!.size)
    assertEquals("taskB", dependsOn[0].target)
    assertNull(dependsOn[0].projects, "Same-project deps should not have projects field")
  }

  @Test
  fun `test a task whose dependency set cannot be fully resolved stays cacheable and fails open`() {
    val project = ProjectBuilder.builder().build()
    val task = project.tasks.register("packagesOtherProject").get()
    // Neither path exists, so the set is knowably short. Cacheability is Gradle's verdict, not
    // the plugin's: the inputs over-declare instead.
    task.dependsOn(":other:jar")
    task.dependsOn(":missing:jar")

    val result =
        processTask(
            task,
            projectBuildPath = ":project",
            projectRoot = project.projectDir.path,
            workspaceRoot = project.rootDir.path,
            externalNodes = mutableMapOf(),
            dependencies = mutableSetOf(),
            targetNameOverrides = emptyMap(),
            buildOutputClassifier = BuildOutputClassifier.forBuild(project),
            project = project)

    assertEquals(true, result["cache"])
    val inputs = result["inputs"] as? List<*>
    assertNotNull(inputs)
    assertTrue(
        inputs!!.any {
          it is Map<*, *> && it["dependentTasksOutputFiles"] == "**/*" && it["transitive"] == true
        },
        "a short dependency set must over-declare the catch-all, got $result")
  }

  @Test
  fun `test a self-referential dependsOn terminates`() {
    val project = ProjectBuilder.builder().build()
    val task = project.tasks.register("cyclicDeps").get()
    // Gradle stores dependsOn in a Set, and hashing a self-referential list overflows — a cycle
    // is reachable only through a Callable.
    val cyclic = mutableListOf<Any>(":other:jar")
    cyclic.add(cyclic)
    task.dependsOn(java.util.concurrent.Callable { cyclic })

    val result =
        processTask(
            task,
            projectBuildPath = ":project",
            projectRoot = project.projectDir.path,
            workspaceRoot = project.rootDir.path,
            externalNodes = mutableMapOf(),
            dependencies = mutableSetOf(),
            targetNameOverrides = emptyMap(),
            buildOutputClassifier = BuildOutputClassifier.forBuild(project),
            project = project)

    assertNotNull(result["executor"])
  }

  @Test
  fun `test a provider dependsOn resolves through the engine`() {
    val project = ProjectBuilder.builder().build()
    java.io.File(project.projectDir, "build.gradle").writeText("")
    val other = ProjectBuilder.builder().withParent(project).withName("other").build()
    other.tasks.register("jar")
    project.tasks.register("producedByProvider")
    val task = project.tasks.register("consumesProvider").get()
    // `named().map { }` yields a plain Provider, not a TaskProvider.
    task.dependsOn(project.tasks.named("producedByProvider").map { it })
    task.dependsOn(":other:jar") // the deadlocking shape (#36668)

    val result =
        processTask(
            task,
            projectBuildPath = ":project",
            projectRoot = project.projectDir.path,
            workspaceRoot = project.rootDir.path,
            externalNodes = mutableMapOf(),
            dependencies = mutableSetOf(),
            targetNameOverrides = emptyMap(),
            buildOutputClassifier = BuildOutputClassifier.forBuild(project),
            project = project)

    val dependsOn = result["dependsOn"]?.toString() ?: ""
    assertTrue(
        dependsOn.contains("producedByProvider"),
        "the provider's task must survive the safe resolution, got $dependsOn")
    assertTrue(dependsOn.contains("jar"), "the path edge must also survive, got $dependsOn")
  }

  @Test
  fun `test a Groovy closure dependsOn receives the task and is expanded`() {
    val project = ProjectBuilder.builder().build()
    java.io.File(project.projectDir, "build.gradle").writeText("")
    val produced = project.tasks.register("producedByGroovyClosure").get()
    val task = project.tasks.register("consumesGroovyClosure").get()
    // Gradle passes the task to `dependsOn { … }`; a Closure is a Callable, so a no-arg call
    // throws.
    task.dependsOn(
        object : Closure<Any?>(this) {
          fun doCall(owner: Task): Any? {
            requireNotNull(owner) { "Gradle passes the task to a dependsOn closure" }
            return produced
          }
        })
    task.dependsOn(":other:jar") // the deadlocking shape (#36668)

    val result =
        processTask(
            task,
            projectBuildPath = ":project",
            projectRoot = project.projectDir.path,
            workspaceRoot = project.rootDir.path,
            externalNodes = mutableMapOf(),
            dependencies = mutableSetOf(),
            targetNameOverrides = emptyMap(),
            buildOutputClassifier = BuildOutputClassifier.forBuild(project),
            project = project)

    val dependsOn = result["dependsOn"]?.toString() ?: ""
    assertTrue(
        dependsOn.contains("producedByGroovyClosure"),
        "the closure's task must survive the safe resolution, got $dependsOn")
  }

  @Test
  fun `test a Callable dependsOn is expanded rather than dropped`() {
    val project = ProjectBuilder.builder().build()
    java.io.File(project.projectDir, "build.gradle").writeText("")
    val produced = project.tasks.register("producedByClosure").get()
    val task = project.tasks.register("consumesClosure").get()
    // `dependsOn { … }` stores a Callable; Gradle resolves it by calling it.
    task.dependsOn(java.util.concurrent.Callable { produced })
    task.dependsOn(":other:jar") // the deadlocking shape (#36668)

    val result =
        processTask(
            task,
            projectBuildPath = ":project",
            projectRoot = project.projectDir.path,
            workspaceRoot = project.rootDir.path,
            externalNodes = mutableMapOf(),
            dependencies = mutableSetOf(),
            targetNameOverrides = emptyMap(),
            buildOutputClassifier = BuildOutputClassifier.forBuild(project),
            project = project)

    val dependsOn = result["dependsOn"]?.toString() ?: ""
    assertTrue(
        dependsOn.contains("producedByClosure"),
        "the closure's task must survive the safe resolution, got $dependsOn")
  }

  @Test
  fun `test processTask basic properties`() {
    val project = ProjectBuilder.builder().build()
    val task = project.tasks.register("compileJava").get()
    task.group = "build"
    task.description = "Compiles Java source files"

    val buildOutputClassifier = BuildOutputClassifier.forBuild(project)
    val result =
        processTask(
            task,
            projectBuildPath = ":project",
            projectRoot = project.projectDir.path,
            workspaceRoot = project.rootDir.path,
            externalNodes = mutableMapOf(),
            dependencies = mutableSetOf(),
            targetNameOverrides = emptyMap(),
            buildOutputClassifier = buildOutputClassifier,
            project = project)

    assertEquals(true, result["cache"])
    assertEquals(result["executor"], "@nx/gradle:gradle")
    assertNotNull(result["metadata"])
    assertNotNull(result["options"])
  }

  @Test
  fun `publishToMavenLocal tasks are not cacheable`() {
    val project = ProjectBuilder.builder().build()
    assertFalse(
        isCacheable(project.tasks.register("publishPluginMavenPublicationToMavenLocal").get()))
    assertFalse(isCacheable(project.tasks.register("publishToMavenLocal").get()))
    assertTrue(isCacheable(project.tasks.register("compileJava").get()))
  }

  @Nested
  inner class GetInputsForTaskTests {
    lateinit var project: Project
    lateinit var workspaceRoot: String
    lateinit var projectRoot: String

    @BeforeEach
    fun projectSetup() {
      project = ProjectBuilder.builder().build()
      workspaceRoot = project.rootDir.path
      projectRoot = project.projectDir.path
    }

    @Test
    fun `test getInputsForTask with dependsOn outputs exclusion`() {
      // Create dependent task with outputs
      val dependentTask = project.tasks.register("dependentTask").get()
      val outputFile = java.io.File("$workspaceRoot/dist/output.jar")
      dependentTask.outputs.file(outputFile)

      // Create main task with inputs and dependsOn
      val mainTask = project.tasks.register("mainTask").get()
      mainTask.dependsOn(dependentTask)

      // Add inputs - one that matches dependent output, one that doesn't
      val inputFile1 = java.io.File("$workspaceRoot/dist/output.jar") // Should be excluded
      val inputFile2 = java.io.File("$workspaceRoot/src/main.kt") // Should be included
      mainTask.inputs.files(inputFile1, inputFile2)

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
      val result =
          getInputsForTask(
              null, mainTask, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)

      assertNotNull(result)

      // Should contain consolidated dependentTasksOutputFiles glob pattern for jar extension
      assertTrue(
          result!!.any {
            it is Map<*, *> &&
                it["dependentTasksOutputFiles"] == "**/*.jar" &&
                it["transitive"] == true
          })

      // Should contain the non-conflicting input file
      assertTrue(result.any { it == includeIgnoredInput("{projectRoot}/src/main.kt") })
    }

    @Test
    fun `test a resolved path dependsOn feeds precise patterns instead of the catch-all`() {
      val other = ProjectBuilder.builder().withParent(project).withName("other").build()
      val jar = other.tasks.register("jar").get()
      jar.outputs.file(java.io.File(workspaceRoot, "other/build/libs/other.jar"))

      val task = project.tasks.register("consumesResolvedPath").get()
      task.dependsOn(":other:jar")

      val result =
          getInputsForTask(
              null,
              task,
              projectRoot,
              workspaceRoot,
              mutableMapOf(),
              BuildOutputClassifier(
                  listOf(
                      java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build"))))

      assertNotNull(result)
      assertFalse(
          result!!.any { it is Map<*, *> && it["dependentTasksOutputFiles"] == "**/*" },
          "a fully resolved path must not fail open, got $result")
      assertTrue(
          result.any { it is Map<*, *> && it["dependentTasksOutputFiles"] == "**/*.jar" },
          "the resolved task's outputs must feed precise patterns, got $result")
    }

    @Test
    fun `test a FileCollection's builtBy resolves through the safe resolver`() {
      val other = ProjectBuilder.builder().withParent(project).withName("other").build()
      val jar = other.tasks.register("jar").get()
      jar.outputs.file(java.io.File(workspaceRoot, "other/build/libs/other.jar"))
      val builder = project.tasks.register("builderTask").get()

      val task = project.tasks.register("consumesContainer").get()
      task.dependsOn(":other:jar")
      // builtBy holds a task and a path string; the string is the deadlock shape (#36668).
      task.dependsOn(project.files("some.txt").builtBy(builder, ":other:jar"))

      val resolved = getDependsOnTask(task)
      assertTrue(
          resolved.containsAll(setOf(jar, builder)), "expected both producers, got $resolved")

      val result =
          getInputsForTask(
              null,
              task,
              projectRoot,
              workspaceRoot,
              mutableMapOf(),
              BuildOutputClassifier(
                  listOf(
                      java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build"))))

      assertNotNull(result)
      assertFalse(
          result!!.any { it is Map<*, *> && it["dependentTasksOutputFiles"] == "**/*" },
          "a fully resolved builtBy must not fail open, got $result")
      assertTrue(
          result.any { it is Map<*, *> && it["dependentTasksOutputFiles"] == "**/*.jar" },
          "the builtBy producer's outputs must feed precise patterns, got $result")
    }

    @Test
    fun `test a bare name inside another project's container resolves in that project`() {
      val other = ProjectBuilder.builder().withParent(project).withName("other").build()
      other.tasks.register("jar")
      val theirs = other.tasks.register("assemble").get()
      val ours = project.tasks.register("assemble").get()

      val task = project.tasks.register("consumesTheirFiles").get()
      task.dependsOn(":other:jar")
      // No qualified path in the container, so it keeps its own resolver: "assemble" is other's.
      task.dependsOn(other.files("theirs.txt").builtBy("assemble"))

      val resolved = getDependsOnTask(task)
      assertTrue(theirs in resolved, "expected the producer's own task, got $resolved")
      assertFalse(ours in resolved, "must not resolve against the consumer, got $resolved")
    }

    @Test
    fun `test a bare name beside a qualified path in a foreign container resolves in that project`() {
      val other = ProjectBuilder.builder().withParent(project).withName("other").build()
      val jar = other.tasks.register("jar").get()
      jar.outputs.file(java.io.File(workspaceRoot, "other/build/libs/other.jar"))
      val theirs = other.tasks.register("assemble").get()
      val ours = project.tasks.register("assemble").get()

      val task = project.tasks.register("consumesMixedContainer").get()
      // The qualified path forces a copy; the bare name must still go to the container's own
      // resolver, not the consumer's.
      task.dependsOn(other.files("theirs.txt").builtBy("assemble", ":other:jar"))

      val resolved = getDependsOnTask(task)
      assertTrue(resolved.containsAll(setOf(theirs, jar)), "expected other's tasks, got $resolved")
      assertFalse(ours in resolved, "must not resolve against the consumer, got $resolved")
      val result =
          getInputsForTask(
              null,
              task,
              projectRoot,
              workspaceRoot,
              mutableMapOf(),
              BuildOutputClassifier(
                  listOf(
                      java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build"))))
      assertFalse(
          result!!.any { it is Map<*, *> && it["dependentTasksOutputFiles"] == "**/*" },
          "a fully resolved foreign container must not fail open, got $result")
      assertTrue(
          result.any { it is Map<*, *> && it["dependentTasksOutputFiles"] == "**/*.jar" },
          "the container's producers must feed precise patterns, got $result")
    }

    @Test
    fun `test a Buildable's dependencies pass through the safe resolver`() {
      val other = ProjectBuilder.builder().withParent(project).withName("other").build()
      val jar = other.tasks.register("jar").get()

      val task = project.tasks.register("consumesBuildable").get()
      task.dependsOn(":other:jar")
      // A bare Buildable is visited by the walker directly, so its path must still be intercepted.
      val buildable =
          object : org.gradle.api.Buildable {
            override fun getBuildDependencies() =
                project.files("built.txt").builtBy(":other:jar").buildDependencies
          }
      task.dependsOn(buildable)

      assertTrue(jar in getDependsOnTask(task), "expected the Buildable's producer")
    }

    @Test
    fun `test an absolute path from another build resolves in that build`() {
      // A second ProjectBuilder root is a separate build, as an included build is.
      val otherBuild = ProjectBuilder.builder().withName("other-build").build()
      val theirs = otherBuild.tasks.register("report").get()
      val ours = project.tasks.register("report").get()

      val task = project.tasks.register("aggregates").get()
      // The container was built in the other build; ":report" means that build's root task.
      task.dependsOn(otherBuild.files("r.txt").builtBy(":report").buildDependencies)

      val resolved = getDependsOnTask(task)
      assertTrue(theirs in resolved, "expected the other build's task, got $resolved")
      assertFalse(
          ours in resolved, "must not resolve the path in the consumer's build, got $resolved")
    }

    @Test
    fun `test a bare name inside another build's container is lost, not guessed`() {
      val otherBuild = ProjectBuilder.builder().withName("other-build").build()
      val theirReport = otherBuild.tasks.register("report").get()
      val theirAssemble = otherBuild.tasks.register("assemble").get()
      val ourAssemble = project.tasks.register("assemble").get()

      val task = project.tasks.register("aggregates").get()
      // The absolute path forces a copy; the bare name's project is unknown across builds.
      task.dependsOn(otherBuild.files("r.txt").builtBy("assemble", ":report").buildDependencies)

      val resolved = getDependsOnTask(task)
      assertTrue(theirReport in resolved, "the absolute path resolves in that build, got $resolved")
      assertFalse(ourAssemble in resolved, "must not resolve against the consumer, got $resolved")
      assertFalse(theirAssemble in resolved, "cannot know the container's project, got $resolved")
      val result =
          getInputsForTask(
              null,
              task,
              projectRoot,
              workspaceRoot,
              mutableMapOf(),
              BuildOutputClassifier(
                  listOf(
                      java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build"))))
      assertTrue(
          result!!.any { it is Map<*, *> && it["dependentTasksOutputFiles"] == "**/*" },
          "a bare name in a foreign build's container must fail open, got $result")
    }

    @Test
    fun `test an input-wired producer is a dependency`() {
      val other = ProjectBuilder.builder().withParent(project).withName("other").build()
      val jar = other.tasks.register("jar").get()
      val producer = project.tasks.register("producesInput").get()
      producer.outputs.file(java.io.File(workspaceRoot, "build/produced.txt"))

      val task = project.tasks.register("consumesOutput").get()
      task.dependsOn(":other:jar")
      // Gradle's getTaskDependencies() is dependsOn plus inputs; both halves must be walked.
      task.inputs.files(producer.outputs.files)

      val resolved = getDependsOnTask(task)
      assertTrue(resolved.containsAll(setOf(jar, producer)), "expected both halves, got $resolved")
    }

    @Test
    fun `test lookupTask splits absolute, relative and nested forms`() {
      val other = ProjectBuilder.builder().withParent(project).withName("other").build()
      val sub = ProjectBuilder.builder().withParent(project).withName("sub").build()
      val nested = ProjectBuilder.builder().withParent(other).withName("nested").build()
      other.tasks.register("jar")
      sub.tasks.register("compileJava")
      nested.tasks.register("test")

      assertEquals(":other:jar", lookupTask(project, ":other:jar")?.path)
      assertEquals(":sub:compileJava", lookupTask(project, "sub:compileJava")?.path)
      assertEquals(":other:nested:test", lookupTask(project, ":other:nested:test")?.path)
    }

    @Test
    fun `test lookupTask returns null for a project that does not exist`() {
      assertNull(
          lookupTask(project, ":nosuchproject:jar"),
          "must not invent a project that is not in the build")
    }

    @Test
    fun `test lookupTask rejects a trailing colon and resolves bare names in the owner`() {
      ProjectBuilder.builder().withParent(project).withName("other").build()
      project.tasks.register("classes")

      // ":other:" names no task; a bare name resolves inside the declaring project.
      assertNull(lookupTask(project, ":other:"), "a trailing colon names no task")
      assertEquals(":classes", lookupTask(project, "classes")?.path)
    }

    @Test
    fun `test findCachingContextGetDependencies dispatches Gradle 8 and Gradle 9_9 signatures`() {
      val task = project.tasks.register("target").get()
      val dep = project.tasks.register("upstream").get()
      val container = TaskDependencyContainer { _ -> }

      // Non-public receiver subclasses extending public base classes mirror
      // `private class SafeResolveContext : CachingTaskDependencyResolveContext`.
      val gradle8Stub = PrivateGradle8ResolveContextStub(setOf(dep))
      val gradle8Handle = findCachingContextGetDependencies(Gradle8ResolveContextStub::class.java)
      val gradle8Result = gradle8Handle.invoke(gradle8Stub, task, container) as Set<*>
      assertEquals(setOf(dep), gradle8Result)
      assertSame(task, gradle8Stub.receivedTask)
      assertSame(container, gradle8Stub.receivedDependencies)

      val gradle99Stub = PrivateGradle99ResolveContextStub(setOf(dep))
      val gradle99Handle = findCachingContextGetDependencies(Gradle99ResolveContextStub::class.java)
      val gradle99Result = gradle99Handle.invoke(gradle99Stub, task, container) as Set<*>
      assertEquals(setOf(dep), gradle99Result)
      assertSame(task, gradle99Stub.receivedTask)
      assertSame(container, gradle99Stub.receivedDependencies)
    }

    @Test
    fun `test findCachingContextGetDependencies propagates exceptions directly without wrapping`() {
      val task = project.tasks.register("target").get()
      val container = TaskDependencyContainer { _ -> }
      val handle = findCachingContextGetDependencies(ThrowingResolveContextStub::class.java)

      val runtimeErr =
          assertThrows(IllegalStateException::class.java) {
            handle.invoke(
                ThrowingResolveContextStub(IllegalStateException("boom")), task, container)
          }
      assertEquals("boom", runtimeErr.message)

      val linkageErr =
          assertThrows(NoSuchMethodError::class.java) {
            handle.invoke(
                ThrowingResolveContextStub(NoSuchMethodError("missing-internal")), task, container)
          }
      assertEquals("missing-internal", linkageErr.message)
    }

    @Test
    fun `test dependsOn declared as a nested list is still seen`() {
      val task = project.tasks.register("nestedDeps").get()
      // Gradle stores `dependsOn: [a, b]` as ONE element, so a flat scan misses the paths.
      task.dependsOn(listOf(":a:test", listOf(":b:test")))

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
      val result =
          getInputsForTask(
              null, task, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)

      assertNotNull(result)
      assertTrue(
          result!!.any {
            it is Map<*, *> && it["dependentTasksOutputFiles"] == "**/*" && it["transitive"] == true
          },
          "a nested qualified path must still trigger the catch-all, got $result")
    }

    @Test
    fun `test getInputsForTask fails open to the catch-all for a recovered path dependsOn`() {
      // :some:other:project is not in the build, so the path cannot resolve and inputs must fail
      // open.
      val mainTask = project.tasks.register("pathDependentTask").get()
      mainTask.dependsOn(":some:other:project:jar")

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
      val result =
          getInputsForTask(
              null, mainTask, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)

      assertNotNull(result)
      assertTrue(
          result!!.any {
            it is Map<*, *> && it["dependentTasksOutputFiles"] == "**/*" && it["transitive"] == true
          },
          "a task with a qualified-path dependsOn must over-declare the catch-all, got $result")
    }

    @Test
    fun `test getInputsForTask consolidates by extension`() {
      val dependentTask = project.tasks.register("dependentTask").get()

      // Add file outputs with different extensions
      val jarFile = java.io.File("$workspaceRoot/dist/app.jar")
      val classFile = java.io.File("$workspaceRoot/dist/classes/Main.class")
      dependentTask.outputs.file(jarFile)
      dependentTask.outputs.file(classFile)

      val mainTask = project.tasks.register("mainTask").get()
      mainTask.dependsOn(dependentTask)

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
      val result =
          getInputsForTask(
              null, mainTask, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)

      assertNotNull(result)

      // Should have consolidated glob patterns by extension
      assertTrue(
          result!!.any {
            it is Map<*, *> &&
                it["dependentTasksOutputFiles"] == "**/*.jar" &&
                it["transitive"] == true
          })
      assertTrue(
          result.any {
            it is Map<*, *> &&
                it["dependentTasksOutputFiles"] == "**/*.class" &&
                it["transitive"] == true
          })

      // Should only have 2 dependentTasksOutputFiles entries (one per extension)
      val dependentTasksOutputFilesCount =
          result.count { it is Map<*, *> && it.containsKey("dependentTasksOutputFiles") }
      assertEquals(2, dependentTasksOutputFilesCount)
    }

    @Test
    fun `test getInputsForTask collapses to the catch-all when a dependency declares a directory output`() {
      // Archive dep -> "**/*.jar"; Copy dep -> "**/*"; the catch-all subsumes, so it collapses.
      val jarProducer =
          project.tasks.register("jarProducer", org.gradle.api.tasks.bundling.Jar::class.java).get()
      jarProducer.archiveExtension.set("jar")

      val copyDep =
          project.tasks.register("copyBundled", org.gradle.api.tasks.Copy::class.java).get()
      copyDep.from(java.io.File("$workspaceRoot/dist/bundle.tar.gz"))
      copyDep.into(java.io.File("$workspaceRoot/build/bundled"))

      val consumer = project.tasks.register("consumerDeterministic").get()
      consumer.dependsOn(jarProducer, copyDep)

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))

      fun outputFileGlobs(): Set<String> =
          getInputsForTask(
                  null, consumer, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)
              ?.filterIsInstance<Map<*, *>>()
              ?.mapNotNull { it["dependentTasksOutputFiles"] as? String }
              ?.toSet() ?: emptySet()

      // Clean tree: no artifact files on disk.
      val clean = outputFileGlobs()

      // Built tree: create the generated source and jar output on disk (transient build state).
      java.io.File("$workspaceRoot/dist").mkdirs()
      java.io.File("$workspaceRoot/dist/bundle.tar.gz").writeText("x")
      java.io.File("$workspaceRoot/build/libs").mkdirs()
      java.io.File("$workspaceRoot/build/libs/app.jar").writeText("x")
      val built = outputFileGlobs()

      // The derivation must be a pure function of the task model, not of on-disk build state.
      assertEquals(
          clean,
          built,
          "dependentTasksOutputFiles must not change between a clean and a built tree")

      assertEquals(
          setOf("**/*"),
          clean,
          "The catch-all must subsume the specific globs (jar, gz), got $clean")
    }

    @Test
    fun `test getInputsForTask archive dependency yields its precise extension without the catch-all`() {
      val jarProducer =
          project.tasks.register("jarProducer", org.gradle.api.tasks.bundling.Jar::class.java).get()
      jarProducer.archiveExtension.set("jar")

      val consumer = project.tasks.register("consumerArchiveOnly").get()
      consumer.dependsOn(jarProducer)

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
      val globs =
          getInputsForTask(
                  null, consumer, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)
              ?.filterIsInstance<Map<*, *>>()
              ?.mapNotNull { it["dependentTasksOutputFiles"] as? String }
              ?.toSet() ?: emptySet()

      assertTrue(
          globs.contains("**/*.jar"),
          "Expected the precise jar glob from archiveExtension, got $globs")
      assertFalse(
          globs.contains("**/*"),
          "An archive-only dependency must not trigger the catch-all, got $globs")
    }

    @Test
    fun `test getInputsForTask falls back to catch-all for uncharacterizable directory output`() {
      val opaqueDep = project.tasks.register("opaqueDep").get()
      opaqueDep.outputs.dir(java.io.File("$workspaceRoot/build/opaque"))

      val consumer = project.tasks.register("consumerOpaque").get()
      consumer.dependsOn(opaqueDep)

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))

      fun outputFileGlobs(): Set<String> =
          getInputsForTask(
                  null, consumer, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)
              ?.filterIsInstance<Map<*, *>>()
              ?.mapNotNull { it["dependentTasksOutputFiles"] as? String }
              ?.toSet() ?: emptySet()

      val clean = outputFileGlobs()
      java.io.File("$workspaceRoot/build/opaque").mkdirs()
      java.io.File("$workspaceRoot/build/opaque/thing.dat").writeText("x")
      val built = outputFileGlobs()

      assertEquals(clean, built, "catch-all must be deterministic across clean and built trees")
      assertTrue(
          clean.contains("**/*"), "Expected catch-all for an opaque directory output, got $clean")
    }

    @Test
    fun `test getInputsForTask over-declares catch-all when a dependency output read fails`() {
      // A TaskOutputs implementing only the public interface makes the reflective
      // getFileProperties() read throw; the dependency must over-declare "**/*".
      val realDep = project.tasks.register("failingDep").get()
      val fakeDep =
          object : org.gradle.api.Task by realDep {
            override fun getOutputs(): org.gradle.api.tasks.TaskOutputs =
                object : org.gradle.api.tasks.TaskOutputs by realDep.outputs {}
          }
      val consumer = project.tasks.register("consumerFailingDep").get()
      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))

      val globs =
          getInputsForTask(
                  setOf(fakeDep),
                  consumer,
                  projectRoot,
                  workspaceRoot,
                  mutableMapOf(),
                  buildOutputClassifier)
              ?.filterIsInstance<Map<*, *>>()
              ?.mapNotNull { it["dependentTasksOutputFiles"] as? String }
              ?.toSet() ?: emptySet()

      assertTrue(
          globs.contains("**/*"),
          "A dependency whose output model can't be read must over-declare **/*, got $globs")
    }

    @Test
    fun `test getInputsForTask falls back to catch-all for a fileTree-only Copy dependency`() {
      val treeDir = java.io.File("$workspaceRoot/dist/tree").apply { mkdirs() }
      java.io.File(treeDir, "a.dat").writeText("x")
      val copyDep = project.tasks.register("copyTree", org.gradle.api.tasks.Copy::class.java).get()
      copyDep.from(project.fileTree(treeDir))
      copyDep.into(java.io.File("$workspaceRoot/build/tree-out"))

      val consumer = project.tasks.register("consumerTree").get()
      consumer.dependsOn(copyDep)

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))

      fun outputFileGlobs(): Set<String> =
          getInputsForTask(
                  null, consumer, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)
              ?.filterIsInstance<Map<*, *>>()
              ?.mapNotNull { it["dependentTasksOutputFiles"] as? String }
              ?.toSet() ?: emptySet()

      val clean = outputFileGlobs()
      java.io.File(treeDir, "b.json").writeText("{}")
      val built = outputFileGlobs()

      assertEquals(clean, built, "catch-all must be deterministic across clean and built trees")
      assertTrue(
          clean.contains("**/*"),
          "fileTree-only Copy dependency should yield the catch-all, got $clean")
      assertFalse(
          clean.contains("**/*.dat"), "FileTree contents must not be enumerated, got $clean")
      assertFalse(
          clean.contains("**/*.json"), "FileTree contents must not be enumerated, got $clean")
    }

    @Test
    fun `test getInputsForTask does not use catch-all for a typed compile dependency`() {
      project.plugins.apply("java")
      val compileJava = project.tasks.getByName("compileJava")

      val consumer = project.tasks.register("consumerCompile").get()
      consumer.dependsOn(compileJava)

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
      val result =
          getInputsForTask(
              null, consumer, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)
      val globs =
          result
              ?.filterIsInstance<Map<*, *>>()
              ?.mapNotNull { it["dependentTasksOutputFiles"] as? String }
              ?.toSet() ?: emptySet()

      // Typed compile task (directory output, but typed) yields a specific class glob, not "**/*".
      assertTrue(globs.contains("**/*.class"), "Expected class from JavaCompile, got $globs")
      assertFalse(
          globs.contains("**/*"),
          "Typed compile dependency must not trigger the catch-all, got $globs")
    }

    @Test
    fun `test getInputsForTask emits a directory glob for a committed Copy source dir`() {
      // A glob keeps files added AFTER graph computation covered; a per-file listing would not.
      val resourcesDir = java.io.File("$workspaceRoot/src/main/resources").apply { mkdirs() }
      java.io.File(resourcesDir, "application.conf").writeText("key = value")
      val copyTask =
          project.tasks.register("copyResources", org.gradle.api.tasks.Copy::class.java).get()
      copyTask.from(resourcesDir)
      copyTask.into(java.io.File("$workspaceRoot/build/out"))

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
      val result =
          getInputsForTask(
              null, copyTask, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)!!

      val dirGlob = "{projectRoot}/src/main/resources/**/*"
      assertTrue(
          result.contains(includeIgnoredInput(dirGlob)),
          "Expected directory glob $dirGlob, got $result")
      assertFalse(
          result.contains(includeIgnoredInput("{projectRoot}/src/main/resources/application.conf")),
          "Files under a globbed source dir must not be enumerated, got $result")
    }

    @Test
    fun `test getInputsForTask emits a directory glob for the processResources source dir`() {
      // The idiomatic wiring: processResources copies from the main SourceDirectorySet.
      project.plugins.apply("java")
      val resourcesDir = java.io.File("$workspaceRoot/src/main/resources").apply { mkdirs() }
      java.io.File(resourcesDir, "application.conf").writeText("key = value")

      val processResources = project.tasks.getByName("processResources")
      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
      val result =
          getInputsForTask(
              null,
              processResources,
              projectRoot,
              workspaceRoot,
              mutableMapOf(),
              buildOutputClassifier)!!

      val dirGlob = "{projectRoot}/src/main/resources/**/*"
      assertTrue(
          result.contains(includeIgnoredInput(dirGlob)),
          "Expected directory glob $dirGlob, got $result")
      assertFalse(
          result.contains(includeIgnoredInput("{projectRoot}/src/main/resources/application.conf")),
          "Resource files under a globbed source dir must not be enumerated, got $result")
    }

    @Test
    fun `test getInputsForTask does not emit directory globs for build output copy source dirs`() {
      val generatedDir = java.io.File("$workspaceRoot/dist/generated").apply { mkdirs() }
      java.io.File(generatedDir, "bundle.tar.gz").writeText("x")
      val copyTask =
          project.tasks.register("copyGenerated", org.gradle.api.tasks.Copy::class.java).get()
      copyTask.from(generatedDir)
      copyTask.into(java.io.File("$workspaceRoot/build/out"))

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
      val result =
          getInputsForTask(
              null, copyTask, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)
              ?: emptyList()

      assertFalse(
          result.any { it.toString().contains("generated") },
          "Build output copy source dirs must not become globs or direct inputs, got $result")
    }

    @Test
    fun `test getInputsForTask declares a non-build copy source the same on clean and built trees`() {
      // dist/ is written by another tool, so it isn't a Gradle build dir.
      val copyTask =
          project.tasks.register("bundleWeb", org.gradle.api.tasks.Copy::class.java).get()
      copyTask.from(java.io.File("$workspaceRoot/dist/app.tar.gz"))
      copyTask.from(java.io.File("$workspaceRoot/web-dist"))
      copyTask.into(java.io.File("$workspaceRoot/build/out"))
      val classifier = BuildOutputClassifier(listOf(java.io.File(workspaceRoot, "build")))
      fun inputs() =
          getInputsForTask(null, copyTask, projectRoot, workspaceRoot, mutableMapOf(), classifier)
              ?.toSet()

      val clean = inputs()
      java.io.File("$workspaceRoot/dist").mkdirs()
      java.io.File("$workspaceRoot/dist/app.tar.gz").writeText("x")
      java.io.File("$workspaceRoot/web-dist").mkdirs()
      java.io.File("$workspaceRoot/web-dist/index.html").writeText("x")
      val built = inputs()

      assertEquals(clean, built)
      assertTrue(
          built!!.contains(includeIgnoredInput("{projectRoot}/dist/app.tar.gz")),
          "Expected the copied file as an input, got $built")
      assertTrue(
          built.contains(includeIgnoredInput("{projectRoot}/web-dist/**/*")),
          "Expected a glob for the copied dir, got $built")
    }

    @Test
    fun `test getInputsForTask resolves relative copy sources outside the project`() {
      val root = ProjectBuilder.builder().build()
      val app = ProjectBuilder.builder().withParent(root).withName("app").build()
      val copyTask = app.tasks.register("bundleWeb", org.gradle.api.tasks.Copy::class.java).get()
      copyTask.from("../web/dist/app.tar.gz")
      copyTask.from("../web/site")
      copyTask.into(app.layout.buildDirectory.dir("out"))
      val classifier = BuildOutputClassifier(listOf(app.layout.buildDirectory.get().asFile))
      fun inputs() =
          getInputsForTask(
                  null,
                  copyTask,
                  app.projectDir.path,
                  root.rootDir.path,
                  mutableMapOf(),
                  classifier)
              ?.toSet()

      val clean = inputs()
      java.io.File(root.rootDir, "web/dist").mkdirs()
      java.io.File(root.rootDir, "web/dist/app.tar.gz").writeText("x")
      java.io.File(root.rootDir, "web/site").mkdirs()
      java.io.File(root.rootDir, "web/site/index.html").writeText("x")
      val built = inputs()

      assertEquals(clean, built)
      assertTrue(
          built!!.contains(includeIgnoredInput("{workspaceRoot}/web/dist/app.tar.gz")),
          "got $built")
      assertTrue(built.contains(includeIgnoredInput("{workspaceRoot}/web/site/**/*")), "got $built")
    }

    @Test
    fun `test getInputsForTask excludes build dirs under a copy source glob`() {
      java.io.File("$workspaceRoot/README.md").writeText("readme")
      val copyTask =
          project.tasks.register("docs", org.gradle.api.tasks.bundling.Zip::class.java).get()
      copyTask.from(project.projectDir)
      val classifier = BuildOutputClassifier(listOf(java.io.File(workspaceRoot, "build")))
      val result =
          getInputsForTask(null, copyTask, projectRoot, workspaceRoot, mutableMapOf(), classifier)!!

      assertTrue(result.contains(includeIgnoredInput("{projectRoot}/**/*")), "got $result")
      assertTrue(
          result.contains(includeIgnoredInput("!{projectRoot}/build/**")),
          "A task must not hash its own build dir, got $result")
    }

    @Test
    fun `test getInputsForTask collapses source-set files into a source root glob`() {
      project.plugins.apply("java")
      val srcDir = java.io.File("$workspaceRoot/src/main/java").apply { mkdirs() }
      java.io.File(srcDir, "Foo.java").writeText("class Foo {}")
      java.io.File(srcDir, "Bar.java").writeText("class Bar {}")

      val compileJava = project.tasks.getByName("compileJava")
      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
      val result =
          getInputsForTask(
              null,
              compileJava,
              projectRoot,
              workspaceRoot,
              mutableMapOf(),
              buildOutputClassifier)!!

      val rootGlob = "{projectRoot}/src/main/java/**/*"
      assertTrue(
          result.contains(includeIgnoredInput(rootGlob)),
          "Expected source root glob $rootGlob, got $result")
      assertFalse(
          result.contains(includeIgnoredInput("{projectRoot}/src/main/java/Foo.java")),
          "Source files under a globbed root must not be enumerated, got $result")
    }

    @Test
    fun `test getInputsForTask keeps main and test source root globs disjoint`() {
      project.plugins.apply("java")
      val mainDir = java.io.File("$workspaceRoot/src/main/java").apply { mkdirs() }
      java.io.File(mainDir, "Foo.java").writeText("class Foo {}")
      val testDir = java.io.File("$workspaceRoot/src/test/java").apply { mkdirs() }
      java.io.File(testDir, "FooTest.java").writeText("class FooTest {}")

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
      fun globsOf(taskName: String): List<Any> =
          getInputsForTask(
                  null,
                  project.tasks.getByName(taskName),
                  projectRoot,
                  workspaceRoot,
                  mutableMapOf(),
                  buildOutputClassifier)
              ?.filter { (it as? Map<*, *>)?.get("fileset").toString().endsWith("/**/*") }
              ?: emptyList()

      val mainGlob = "{projectRoot}/src/main/java/**/*"
      val testGlob = "{projectRoot}/src/test/java/**/*"
      assertTrue(globsOf("compileJava").contains(includeIgnoredInput(mainGlob)))
      assertFalse(globsOf("compileJava").contains(includeIgnoredInput(testGlob)))
      assertTrue(globsOf("compileTestJava").contains(includeIgnoredInput(testGlob)))
      assertFalse(globsOf("compileTestJava").contains(includeIgnoredInput(mainGlob)))
    }

    @Test
    fun `test getInputsForTask Copy task itself derives generated sources but not checked-in or FileTree`() {
      // Only generated (build output) sources glob; checked-in sources are direct inputs and
      // FileTree contents are never enumerated.
      val syncTask =
          project.tasks.register("syncResources", org.gradle.api.tasks.Sync::class.java).get()
      // Generated (the fixture treats "dist" as build output) concrete file sources, intentionally
      // NOT created.
      syncTask.from(java.io.File("$workspaceRoot/dist/bundle.tar.gz"))
      syncTask.from(java.io.File("$workspaceRoot/dist/runner.json"))
      // Checked-in concrete file source (not build output) - must not yield a glob.
      syncTask.from(java.io.File("$workspaceRoot/src/main/resources/config.conf"))
      // A FileTree source whose contents must never be enumerated.
      val leakDir = java.io.File("$workspaceRoot/dist/leak").apply { mkdirs() }
      java.io.File(leakDir, "secret.leak").writeText("x")
      syncTask.from(project.fileTree(leakDir))
      syncTask.into(java.io.File("$workspaceRoot/build/sync-output"))

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))

      fun outputFileGlobs(): Set<String> =
          getInputsForTask(
                  null, syncTask, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)
              ?.filterIsInstance<Map<*, *>>()
              ?.mapNotNull { it["dependentTasksOutputFiles"] as? String }
              ?.toSet() ?: emptySet()

      val clean = outputFileGlobs()
      // Built tree: create the generated source files on disk.
      java.io.File("$workspaceRoot/dist/bundle.tar.gz").writeText("x")
      java.io.File("$workspaceRoot/dist/runner.json").writeText("{}")
      val built = outputFileGlobs()

      assertEquals(clean, built, "Copy source derivation must not depend on on-disk state")
      assertTrue(clean.contains("**/*.gz"), "Expected gz from generated from(File), got $clean")
      assertTrue(clean.contains("**/*.json"), "Expected json from generated from(File), got $clean")
      assertFalse(
          clean.contains("**/*.conf"), "Checked-in Copy source must not produce a glob, got $clean")
      assertFalse(
          clean.contains("**/*.leak"),
          "FileTree source contents must not be enumerated, got $clean")
    }

    @Test
    fun `test getInputsForTask Copy task itself unwraps provider and FileSystemLocation sources`() {
      // Provider / FileSystemLocation sources unwrap without the file existing on disk.

      val syncTask =
          project.tasks.register("syncResources", org.gradle.api.tasks.Sync::class.java).get()
      // Provider<RegularFile>: layout.buildDirectory.file(...) -> build/... (build output), NOT
      // created.
      syncTask.from(project.layout.buildDirectory.file("generated/foo.json"))
      // Bare FileSystemLocation (RegularFile) under dist/ (build output).
      syncTask.from(project.layout.projectDirectory.file("dist/bar.xml"))
      // Checked-in provider source (not build output) - the gate must still skip it.
      syncTask.from(project.provider { java.io.File("$workspaceRoot/src/main/resources/app.conf") })
      syncTask.into(java.io.File("$workspaceRoot/build/sync-output"))

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))

      fun outputFileGlobs(): Set<String> =
          getInputsForTask(
                  null, syncTask, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)
              ?.filterIsInstance<Map<*, *>>()
              ?.mapNotNull { it["dependentTasksOutputFiles"] as? String }
              ?.toSet() ?: emptySet()

      // Clean tree: none of the provider targets exist on disk yet.
      val clean = outputFileGlobs()
      // Built tree: materialize the generated provider target.
      java.io.File("$workspaceRoot/build/generated").mkdirs()
      java.io.File("$workspaceRoot/build/generated/foo.json").writeText("{}")
      val built = outputFileGlobs()

      assertEquals(clean, built, "Provider source derivation must not depend on on-disk state")
      assertTrue(
          clean.contains("**/*.json"),
          "Expected json from from(layout.buildDirectory.file(...)) on a clean tree, got $clean")
      assertTrue(
          clean.contains("**/*.xml"), "Expected xml from a FileSystemLocation source, got $clean")
      assertFalse(
          clean.contains("**/*.conf"),
          "Checked-in provider source must not produce a glob, got $clean")
    }

    @Test
    fun `test getInputsForTask Copy task itself derives its own from() source extensions`() {
      val syncTask =
          project.tasks.register("syncResources", org.gradle.api.tasks.Sync::class.java).get()
      syncTask.from(java.io.File("$workspaceRoot/dist/bundle.tar.gz"))
      syncTask.into(java.io.File("$workspaceRoot/build/sync-output"))

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))

      fun outputFileGlobs(): Set<String> =
          getInputsForTask(
                  null, syncTask, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)
              ?.filterIsInstance<Map<*, *>>()
              ?.mapNotNull { it["dependentTasksOutputFiles"] as? String }
              ?.toSet() ?: emptySet()

      // Clean tree: the bundle does not exist on disk.
      val clean = outputFileGlobs()
      // Built tree: create the generated source.
      java.io.File("$workspaceRoot/dist").mkdirs()
      java.io.File("$workspaceRoot/dist/bundle.tar.gz").writeText("x")
      val built = outputFileGlobs()

      assertEquals(
          clean, built, "The task's own source derivation must not depend on on-disk state")
      assertTrue(
          clean.contains("**/*.gz"),
          "Expected gz from the Copy task's own from(File) source, got $clean")
    }

    @Test
    fun `test getInputsForTask jar sees processResources output through the classes lifecycle task`() {
      // Ocean nx-api: jar -> classes -> {compileJava, processResources}, where processResources is
      // a
      // Copy bundling generated dist/ archives AND copying committed src/main/resources.
      // Regression:
      // jar must watch processResources' OUTPUT via "**/*" (covering committed application.conf);
      // deriving from the copy's sources gave only {gz, json} and silently staled the jar.
      project.plugins.apply("java")

      val processResources =
          project.tasks.getByName("processResources") as org.gradle.api.tasks.Copy
      processResources.from(
          java.io.File("$workspaceRoot/dist/libs/polygraph/cli/bundle/polygraph-bundle.tar.gz"))
      processResources.from(
          java.io.File("$workspaceRoot/dist/libs/polygraph/cli/bundle/polygraph-runner.json"))
      // A committed resource copied through a directory source (only the "**/*" catch-all covers
      // it).
      val resourcesDir = java.io.File("$workspaceRoot/src/main/resources").apply { mkdirs() }
      java.io.File(resourcesDir, "application.conf").writeText("key = value")
      processResources.from(resourcesDir)
      // The generated bundles are intentionally NOT created on disk (clean tree).

      val jar = project.tasks.getByName("jar")
      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))

      val result =
          getInputsForTask(
              null, jar, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)

      println("=== getInputsForTask(jar) inputs (verbatim) ===")
      result?.forEach { println("  $it") }
      println("=== end jar inputs ===")

      assertNotNull(result, "jar inputs should not be null")
      val hasPattern = { p: String ->
        result!!.any { it is Map<*, *> && it["dependentTasksOutputFiles"] == p }
      }
      // The catch-all covers processResources' whole output directory: the generated bundles AND
      // the
      // committed application.conf. This is the fix for the missed-committed-resource regression.
      assertTrue(
          hasPattern("**/*"),
          "jar must watch processResources' output directory via the catch-all, got $result")
      assertFalse(
          hasPattern("**/*.class"),
          "the catch-all subsumes compileJava's **/*.class on jar, got $result")
    }

    @Test
    fun `test getInputsForTask uses archiveExtension for Jar, not source extensions`() {
      // Create a Jar task with source files
      val sourceDir = java.io.File("$workspaceRoot/src/main/java").apply { mkdirs() }
      java.io.File(sourceDir, "Main.java").writeText("public class Main {}")

      val jarTask =
          project.tasks.register("packageJar", org.gradle.api.tasks.bundling.Jar::class.java).get()
      jarTask.from(sourceDir)
      // Set explicit archive extension
      jarTask.archiveExtension.set("jar")
      // Do NOT create the archive output file to simulate clean build

      // Create a consumer task that depends on the Jar task
      val consumerTask = project.tasks.register("consumerJar").get()
      consumerTask.dependsOn(jarTask)

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
      val result =
          getInputsForTask(
              null, consumerTask, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)

      assertNotNull(result, "Result should not be null")

      // Should contain **/*.jar (from archiveExtension), NOT **/*.java (from source)
      assertTrue(
          result!!.any {
            it is Map<*, *> &&
                it["dependentTasksOutputFiles"] == "**/*.jar" &&
                it["transitive"] == true
          },
          "Expected **/*.jar glob from archiveExtension in result: $result")
      assertTrue(
          result.none { it is Map<*, *> && it["dependentTasksOutputFiles"] == "**/*.java" },
          "Should NOT have **/*.java glob for Jar task (uses archiveExtension instead): $result")
    }

    @Test
    fun `test getInputsForTask with a plain dependent yields no output-file globs`() {
      // A dependent task with no recognized type and no declared outputs contributes no
      // dependentTasksOutputFiles globs, and the derivation must not crash.
      val plainTask = project.tasks.register("plainTask").get()

      // Create a consumer task that depends on it
      val consumerTask = project.tasks.register("consumer").get()
      consumerTask.dependsOn(plainTask)

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))

      val result =
          getInputsForTask(
              null, consumerTask, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)

      // No recognized type or declared outputs -> no output-file globs (result may be null if the
      // task has no inputs at all).
      val globs =
          result?.filterIsInstance<Map<*, *>>()?.count {
            it.containsKey("dependentTasksOutputFiles")
          } ?: 0
      assertEquals(0, globs, "Plain dependent should yield no dependentTasksOutputFiles: $result")
    }

    @Test
    fun `test getInputsForTask ignores bin incremental-compilation outputs`() {
      val dependentTask = project.tasks.register("dependentCompile").get()

      val classFile = java.io.File("$workspaceRoot/build/classes/kotlin/main/Main.class")
      val incrementalBin =
          java.io.File("$workspaceRoot/build/tmp/compileJava/previous-compilation-data.bin")
      dependentTask.outputs.file(classFile)
      dependentTask.outputs.file(incrementalBin)

      val mainTask = project.tasks.register("consumerTask").get()
      mainTask.dependsOn(dependentTask)

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
      val result =
          getInputsForTask(
              null, mainTask, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)

      assertNotNull(result)

      assertTrue(
          result!!.any { it is Map<*, *> && it["dependentTasksOutputFiles"] == "**/*.class" })
      assertTrue(
          result.none { it is Map<*, *> && it["dependentTasksOutputFiles"] == "**/*.bin" },
          "Expected no **/*.bin dependentTasksOutputFiles input, got $result")
    }

    @Test
    fun `test getInputsForTask with pre-computed dependsOnTasks`() {
      // Create dependent task with output
      val dependentTask = project.tasks.register("dependentTask").get()
      val outputFile = java.io.File("$workspaceRoot/dist/output.jar")
      dependentTask.outputs.file(outputFile)

      // Create main task with dependsOn
      val mainTask = project.tasks.register("mainTask").get()
      mainTask.dependsOn(dependentTask)

      // Add input file
      val inputFile = java.io.File("$workspaceRoot/src/main.kt")
      mainTask.inputs.files(inputFile)

      // Pre-compute dependsOnTasks using getDependsOnTask
      val preComputedDependsOn = getDependsOnTask(mainTask)

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
      // Test with pre-computed dependsOnTasks
      val resultWithPreComputed =
          getInputsForTask(
              preComputedDependsOn,
              mainTask,
              projectRoot,
              workspaceRoot,
              mutableMapOf(),
              buildOutputClassifier)

      // Test without pre-computed (should compute internally)
      val resultWithoutPreComputed =
          getInputsForTask(
              null, mainTask, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)

      // Both results should be identical
      assertNotNull(resultWithPreComputed)
      assertNotNull(resultWithoutPreComputed)
      assertEquals(resultWithPreComputed!!.size, resultWithoutPreComputed!!.size)

      // Should contain consolidated dependentTasksOutputFiles glob pattern
      assertTrue(
          resultWithPreComputed.any {
            it is Map<*, *> &&
                it["dependentTasksOutputFiles"] == "**/*.jar" &&
                it["transitive"] == true
          })
      assertTrue(
          resultWithoutPreComputed.any {
            it is Map<*, *> &&
                it["dependentTasksOutputFiles"] == "**/*.jar" &&
                it["transitive"] == true
          })

      // Should contain the input file
      assertTrue(
          resultWithPreComputed.any { it == includeIgnoredInput("{projectRoot}/src/main.kt") })
      assertTrue(
          resultWithoutPreComputed.any { it == includeIgnoredInput("{projectRoot}/src/main.kt") })
    }

    @Test
    fun `test getDependsOnForTask with pre-computed dependsOnTasks same project returns null`() {
      // Create a build file so the task dependencies are properly detected
      val buildFile = java.io.File(project.projectDir, "build.gradle")
      buildFile.writeText("// test build file")

      val taskA = project.tasks.register("taskA").get()
      val taskB = project.tasks.register("taskB").get()
      val taskC = project.tasks.register("taskC").get()

      taskA.dependsOn(taskB, taskC)

      val dependencies = mutableSetOf<Dependency>()

      // Pre-compute dependsOnTasks using getDependsOnTask
      val preComputedDependsOn = getDependsOnTask(taskA)

      // Test with pre-computed dependsOnTasks
      val resultWithPreComputed = getDependsOnForTask(preComputedDependsOn, taskA, dependencies)

      // Test without pre-computed (should compute internally)
      val dependencies2 = mutableSetOf<Dependency>()
      val resultWithoutPreComputed = getDependsOnForTask(null, taskA, dependencies2)

      // Same-project dependencies use object format without projects field
      assertNotNull(
          resultWithPreComputed, "Same-project dependsOn should be present (pre-computed)")
      assertNotNull(resultWithoutPreComputed, "Same-project dependsOn should be present (computed)")
      assertEquals(2, resultWithPreComputed!!.size)
      assertEquals(2, resultWithoutPreComputed!!.size)
      assertTrue(
          resultWithPreComputed.all { it.projects == null },
          "Same-project deps should not have projects field")
    }

    @Test
    fun `test dependentTasksOutputFiles consolidation with multiple tasks`() {
      val project = ProjectBuilder.builder().build()
      val workspaceRoot = project.rootDir.path
      val projectRoot = project.projectDir.path

      // Create multiple dependent tasks with different output types
      val dependentTask1 = project.tasks.register("dependentTask1").get()
      val fileOutput = java.io.File("$workspaceRoot/dist/app.jar")
      dependentTask1.outputs.file(fileOutput)

      val dependentTask2 = project.tasks.register("dependentTask2").get()
      val classFile = java.io.File("$workspaceRoot/build/classes/Main.class")
      dependentTask2.outputs.file(classFile)

      val dependentTask3 = project.tasks.register("dependentTask3").get()
      val multipleOutputs =
          listOf(
              java.io.File("$workspaceRoot/reports/test.xml"),
              java.io.File("$workspaceRoot/reports/another.jar"))
      dependentTask3.outputs.files(multipleOutputs)

      // Create main task that depends on all three
      val mainTask = project.tasks.register("mainTask").get()
      mainTask.dependsOn(dependentTask1, dependentTask2, dependentTask3)

      // Add some input files
      val inputFiles =
          listOf(
              java.io.File("$workspaceRoot/src/main.kt"),
              java.io.File("$workspaceRoot/config/app.properties"))
      mainTask.inputs.files(inputFiles)

      // Get dependsOnTasks once and reuse
      val dependsOnTasks = getDependsOnTask(mainTask)
      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
      val result =
          getInputsForTask(
              dependsOnTasks,
              mainTask,
              projectRoot,
              workspaceRoot,
              mutableMapOf(),
              buildOutputClassifier)

      assertNotNull(result)

      // Should have consolidated glob patterns by extension
      assertTrue(
          result!!.any {
            it is Map<*, *> &&
                it["dependentTasksOutputFiles"] == "**/*.jar" &&
                it["transitive"] == true
          })
      assertTrue(
          result.any {
            it is Map<*, *> &&
                it["dependentTasksOutputFiles"] == "**/*.class" &&
                it["transitive"] == true
          })
      assertTrue(
          result.any {
            it is Map<*, *> &&
                it["dependentTasksOutputFiles"] == "**/*.xml" &&
                it["transitive"] == true
          })

      // Should contain regular input files
      assertTrue(result.any { it == includeIgnoredInput("{projectRoot}/src/main.kt") })
      assertTrue(result.any { it == includeIgnoredInput("{projectRoot}/config/app.properties") })

      // Verify we have exactly 3 dependentTasksOutputFiles entries (one per unique extension: jar,
      // class, xml)
      val dependentTasksOutputFilesCount =
          result.count { it is Map<*, *> && it.containsKey("dependentTasksOutputFiles") }
      assertEquals(3, dependentTasksOutputFilesCount)

      // Verify we have the expected number of regular input files (2)
      val regularInputsCount =
          result.count { (it as? Map<*, *>)?.get("fileset").toString().startsWith("{projectRoot}") }
      assertEquals(2, regularInputsCount)
    }

    @Test
    fun `test getInputsForTask classifies inputs by build directory`() {
      val project = ProjectBuilder.builder().build()
      val workspaceRoot = project.rootDir.path
      val projectRoot = project.projectDir.path

      // Ignored but not build output: must still be hashed.
      java.io.File(project.rootDir, ".gitignore").writeText("*.log")

      val mainTask = project.tasks.register("mainTask").get()

      // Add inputs with mixed types
      val sourceFile = java.io.File("$workspaceRoot/src/main.kt") // Source - should be input
      val buildFile = java.io.File("$workspaceRoot/build/classes/Main.class") // Build output
      val logFile = java.io.File("$workspaceRoot/app.log") // Ignored, not build output
      val configFile =
          java.io.File("$workspaceRoot/config/app.properties") // Source - should be input

      mainTask.inputs.files(sourceFile, buildFile, logFile, configFile)

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
      val result =
          getInputsForTask(
              null, mainTask, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)

      assertNotNull(result)

      // Source file should be regular input
      assertTrue(result!!.any { it == includeIgnoredInput("{projectRoot}/src/main.kt") })

      // Config file should be regular input
      assertTrue(result.any { it == includeIgnoredInput("{projectRoot}/config/app.properties") })

      // Build output must NOT be a direct input.
      assertFalse(
          result.any { it == includeIgnoredInput("{projectRoot}/build/classes/Main.class") },
          "Build output should not be a direct input: $result")
      assertTrue(
          result.any { it == includeIgnoredInput("{projectRoot}/app.log") },
          "An ignored file outside the build directory should be a direct input: $result")

      // Extensions are NOT harvested from build output on disk; they are derived from the task
      // model (dependent task outputs). This task has no dependents, so no output-file globs exist.
      assertFalse(
          result.any { it is Map<*, *> && it["dependentTasksOutputFiles"] == "**/*.class" },
          "Extensions must not be harvested from build output on disk: $result")
      assertFalse(
          result.any { it is Map<*, *> && it["dependentTasksOutputFiles"] == "**/*.log" },
          "Extensions must not be harvested from build output on disk: $result")
    }

    @Test
    fun `test getInputsForTask build directory with nested paths`() {
      val project = ProjectBuilder.builder().build()
      val workspaceRoot = project.rootDir.path
      val projectRoot = project.projectDir.path

      val mainTask = project.tasks.register("mainTask").get()

      // Add inputs
      val javaSource = java.io.File("$workspaceRoot/src/Main.java") // Source
      val compiledClass = java.io.File("$workspaceRoot/dist/production/Main.class") // Build output
      val jarTarget = java.io.File("$workspaceRoot/dist/app.jar") // Build output

      mainTask.inputs.files(javaSource, compiledClass, jarTarget)

      val buildOutputClassifier =
          BuildOutputClassifier(
              listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
      val result =
          getInputsForTask(
              null, mainTask, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)

      assertNotNull(result)

      assertTrue(result!!.any { it == includeIgnoredInput("{projectRoot}/src/Main.java") })

      // Build output must NOT be a direct input.
      assertFalse(
          result.any { it == includeIgnoredInput("{projectRoot}/dist/production/Main.class") },
          "Build output should not be a direct input: $result")
      assertFalse(
          result.any { it == includeIgnoredInput("{projectRoot}/dist/app.jar") },
          "Build output should not be a direct input: $result")

      // Extensions are NOT harvested from build output on disk (this task has no dependents).
      assertFalse(
          result.any { it is Map<*, *> && it["dependentTasksOutputFiles"] == "**/*.class" },
          "Extensions must not be harvested from build output on disk: $result")
      assertFalse(
          result.any { it is Map<*, *> && it["dependentTasksOutputFiles"] == "**/*.jar" },
          "Extensions must not be harvested from build output on disk: $result")
    }
  }

  @Test
  fun `test processTask uses getDependsOnTask efficiently`() {
    val project = ProjectBuilder.builder().withName("testProject").build()
    // Create a build file so the task dependencies are properly detected
    val buildFile = java.io.File(project.projectDir, "build.gradle")
    buildFile.writeText("// test build file")

    val dependentTask = project.tasks.register("compile").get()
    val outputFile = java.io.File("${project.rootDir.path}/build/classes/Main.class")
    dependentTask.outputs.file(outputFile)

    val mainTask = project.tasks.register("test").get()
    mainTask.dependsOn(dependentTask)
    mainTask.description = "Run tests"

    // Add inputs
    val inputFile = java.io.File("${project.rootDir.path}/src/test.kt")
    mainTask.inputs.files(inputFile)

    val buildOutputClassifier = BuildOutputClassifier.forBuild(project)
    val result =
        processTask(
            mainTask,
            projectBuildPath = ":testProject",
            projectRoot = project.projectDir.path,
            workspaceRoot = project.rootDir.path,
            externalNodes = mutableMapOf(),
            dependencies = mutableSetOf(),
            targetNameOverrides = emptyMap(),
            buildOutputClassifier = buildOutputClassifier,
            project = project)

    assertNotNull(result)

    // Verify basic target properties
    assertEquals("@nx/gradle:gradle", result["executor"])
    assertEquals(true, result["cache"])
    assertNotNull(result["metadata"])
    assertNotNull(result["options"])

    // Same-project dependsOn should be present as object format without projects field
    val dependsOn = result["dependsOn"] as? List<*>
    assertNotNull(dependsOn, "Same-project dependsOn should be present")
    assertTrue(
        dependsOn!!.any { (it as? DependsOnEntry)?.target == "compile" },
        "Expected dependsOn to contain 'compile', got $dependsOn")

    // Verify inputs contain both regular inputs and consolidated dependentTasksOutputFiles
    val inputs = result["inputs"] as? List<*>
    assertNotNull(inputs)
    assertTrue(inputs!!.any { it == includeIgnoredInput("{projectRoot}/src/test.kt") })
    assertTrue(
        inputs.any {
          it is Map<*, *> &&
              it["dependentTasksOutputFiles"] == "**/*.class" &&
              it["transitive"] == true
        })
  }

  @Nested
  inner class InferExtensionsFromInputPropertiesTests {

    @Test
    fun `compile task infers class and jar with archive dependents`() {
      val kotlinProject = ProjectBuilder.builder().withName("kotlinInferTest").build()
      kotlinProject.plugins.apply("org.jetbrains.kotlin.jvm")

      val compileTestKotlin = kotlinProject.tasks.getByName("compileTestKotlin")
      val dependsOnTasks = getDependsOnTask(compileTestKotlin)

      val extensions =
          inferExtensionsFromInputProperties(
              compileTestKotlin, dependsOnTasks, BuildOutputClassifier.forBuild(kotlinProject))

      assertTrue(extensions.contains("class"), "Expected 'class' extension, got $extensions")
      assertTrue(
          extensions.contains("jar"),
          "Expected 'jar' extension from archive dependents, got $extensions")
    }

    @Test
    fun `kotlin compile task alone infers class via primary branch`() {
      val kotlinProject = ProjectBuilder.builder().withName("kotlinPrimaryBranch").build()
      kotlinProject.plugins.apply("org.jetbrains.kotlin.jvm")

      val compileKotlin = kotlinProject.tasks.getByName("compileKotlin")

      val extensions =
          inferExtensionsFromInputProperties(
              compileKotlin, emptySet(), BuildOutputClassifier.forBuild(kotlinProject))

      assertTrue(
          extensions.contains("class"),
          "Expected 'class' extension from primary branch for KotlinCompile task, got $extensions")
      assertFalse(
          extensions.contains("jar"),
          "Expected no 'jar' extension with empty dependents, got $extensions")
    }

    @Test
    fun `kotlin compile dependent contributes class extension`() {
      val kotlinProject = ProjectBuilder.builder().withName("kotlinDepBranch").build()
      kotlinProject.plugins.apply("org.jetbrains.kotlin.jvm")

      val compileKotlin = kotlinProject.tasks.getByName("compileKotlin")
      val plain = kotlinProject.tasks.register("plain").get()

      val extensions =
          inferExtensionsFromInputProperties(
              plain, setOf(compileKotlin), BuildOutputClassifier.forBuild(kotlinProject))

      assertTrue(
          extensions.contains("class"),
          "Expected 'class' from KotlinCompile dependent, got $extensions")
    }

    @Test
    fun `compile task without archive dependents does not infer jar`() {
      val project = ProjectBuilder.builder().withName("compileOnly").build()
      project.plugins.apply("java")

      val compileJava = project.tasks.getByName("compileJava")

      val extensions =
          inferExtensionsFromInputProperties(
              compileJava, emptySet(), BuildOutputClassifier.forBuild(project))

      assertTrue(extensions.contains("class"), "Expected 'class' extension, got $extensions")
      assertFalse(
          extensions.contains("jar"), "Compile task alone should not infer 'jar', got $extensions")
    }

    @Test
    fun `archive dependent tasks infer their archive extension`() {
      val kotlinProject = ProjectBuilder.builder().withName("kotlinJarTest").build()
      kotlinProject.plugins.apply("org.jetbrains.kotlin.jvm")

      val jarTask = kotlinProject.tasks.getByName("jar")
      val dependentTasks = setOf(jarTask)

      val extensions =
          inferExtensionsFromInputProperties(
              kotlinProject.tasks.getByName("build"),
              dependentTasks,
              BuildOutputClassifier.forBuild(kotlinProject))

      assertTrue(
          extensions.contains("jar"),
          "Expected 'jar' extension from archive task dependency, got $extensions")
    }

    @Test
    fun `test task infers class and jar regardless of dependents`() {
      val kotlinProject = ProjectBuilder.builder().withName("kotlinTestTask").build()
      kotlinProject.plugins.apply("org.jetbrains.kotlin.jvm")

      val testTask = kotlinProject.tasks.getByName("test")
      val extensions =
          inferExtensionsFromInputProperties(
              testTask, emptySet(), BuildOutputClassifier.forBuild(kotlinProject))

      assertTrue(
          extensions.contains("class"), "Expected 'class' extension for Test task, got $extensions")
      assertTrue(
          extensions.contains("jar"), "Expected 'jar' extension for Test task, got $extensions")
    }

    @Test
    fun `plain tasks infer no extensions`() {
      val project = ProjectBuilder.builder().build()
      val task = project.tasks.register("plainTask").get()

      val extensions =
          inferExtensionsFromInputProperties(
              task, emptySet(), BuildOutputClassifier.forBuild(project))

      assertTrue(extensions.isEmpty(), "Expected empty extensions for plain task, got $extensions")
    }
  }

  @Nested
  inner class ProviderBasedDependenciesTests {
    @Test
    fun `compileTestKotlin from kotlin plugin has correct provider dependencies`() {
      val kotlinProject = ProjectBuilder.builder().withName("kotlinProject").build()
      kotlinProject.plugins.apply("org.jetbrains.kotlin.jvm")

      val compileTestKotlin = kotlinProject.tasks.getByName("compileTestKotlin")
      val result = findProviderBasedDependencies(compileTestKotlin)

      assertTrue { result.contains(":compileKotlin") }
      assertTrue { result.contains(":jar") }
      assertTrue { result.contains(":compileJava") }
      assertTrue { result.contains(":checkKotlinGradlePluginConfigurationErrors") }
    }

    @Test
    fun `processTask emits includeDependsOnTasks in sorted order`() {
      val kotlinProject = ProjectBuilder.builder().withName("kotlinProject").build()
      kotlinProject.plugins.apply("org.jetbrains.kotlin.jvm")

      val compileTestKotlin = kotlinProject.tasks.getByName("compileTestKotlin")
      val result =
          processTask(
              compileTestKotlin,
              projectBuildPath = ":kotlinProject",
              projectRoot = kotlinProject.projectDir.path,
              workspaceRoot = kotlinProject.rootDir.path,
              externalNodes = mutableMapOf(),
              dependencies = mutableSetOf(),
              targetNameOverrides = emptyMap(),
              buildOutputClassifier = BuildOutputClassifier.forBuild(kotlinProject),
              project = kotlinProject)

      @Suppress("UNCHECKED_CAST") val options = result["options"] as Map<String, Any?>
      @Suppress("UNCHECKED_CAST")
      val includeDependsOnTasks = options["includeDependsOnTasks"] as List<String>

      assertEquals(
          includeDependsOnTasks.sorted(),
          includeDependsOnTasks,
          "includeDependsOnTasks must be sorted so options (and the ProjectConfiguration hash) stay stable across JVM runs")
    }
  }

  @Nested
  inner class GradleFilesInputsTests {

    @Test
    fun `getGradleFilesInputs returns empty list when no gradle files exist`() {
      val tempDir =
          java.io.File.createTempFile("workspace", "").apply {
            delete()
            mkdirs()
          }

      try {
        val result = getGradleFilesInputs(tempDir.path)
        assertTrue(result.isEmpty(), "Expected empty list when no gradle files exist")
      } finally {
        tempDir.deleteRecursively()
      }
    }

    @Test
    fun `getGradleFilesInputs returns gradle-wrapper files when they exist`() {
      val tempDir =
          java.io.File.createTempFile("workspace", "").apply {
            delete()
            mkdirs()
          }

      try {
        // Create gradle wrapper directory and files
        val gradleWrapperDir = java.io.File(tempDir, "gradle/wrapper")
        gradleWrapperDir.mkdirs()
        java.io.File(gradleWrapperDir, "gradle-wrapper.jar").writeBytes(ByteArray(0))
        java.io.File(gradleWrapperDir, "gradle-wrapper.properties").writeText("distributionUrl=...")

        val result = getGradleFilesInputs(tempDir.path)

        assertEquals(2, result.size, "Expected 2 gradle wrapper files")
        assertTrue(
            result.contains("{workspaceRoot}/gradle/wrapper/gradle-wrapper.jar"),
            "Expected gradle-wrapper.jar in $result")
        assertTrue(
            result.contains("{workspaceRoot}/gradle/wrapper/gradle-wrapper.properties"),
            "Expected gradle-wrapper.properties in $result")
      } finally {
        tempDir.deleteRecursively()
      }
    }

    @Test
    fun `getGradleFilesInputs returns gradle properties when it exists`() {
      val tempDir =
          java.io.File.createTempFile("workspace", "").apply {
            delete()
            mkdirs()
          }

      try {
        // Create only gradle.properties
        java.io.File(tempDir, "gradle.properties").writeText("org.gradle.jvmargs=-Xmx2g")

        val result = getGradleFilesInputs(tempDir.path)

        assertEquals(1, result.size, "Expected 1 gradle file")
        assertTrue(
            result.contains("{workspaceRoot}/gradle.properties"),
            "Expected gradle.properties in $result")
      } finally {
        tempDir.deleteRecursively()
      }
    }

    @Test
    fun `getGradleFilesInputs returns all gradle files when all exist`() {
      val tempDir =
          java.io.File.createTempFile("workspace", "").apply {
            delete()
            mkdirs()
          }

      try {
        // Create all gradle files
        val gradleWrapperDir = java.io.File(tempDir, "gradle/wrapper")
        gradleWrapperDir.mkdirs()
        java.io.File(gradleWrapperDir, "gradle-wrapper.jar").writeBytes(ByteArray(0))
        java.io.File(gradleWrapperDir, "gradle-wrapper.properties").writeText("distributionUrl=...")
        java.io.File(tempDir, "gradle.properties").writeText("org.gradle.jvmargs=-Xmx2g")

        val result = getGradleFilesInputs(tempDir.path)

        assertEquals(3, result.size, "Expected 3 gradle files")
        assertTrue(
            result.contains("{workspaceRoot}/gradle/wrapper/gradle-wrapper.jar"),
            "Expected gradle-wrapper.jar")
        assertTrue(
            result.contains("{workspaceRoot}/gradle/wrapper/gradle-wrapper.properties"),
            "Expected gradle-wrapper.properties")
        assertTrue(
            result.contains("{workspaceRoot}/gradle.properties"), "Expected gradle.properties")
      } finally {
        tempDir.deleteRecursively()
      }
    }

    @Test
    fun `getInputsForTask includes gradle files when they exist`() {
      val tempDir =
          java.io.File.createTempFile("workspace", "").apply {
            delete()
            mkdirs()
          }

      try {
        // Create gradle.properties only
        java.io.File(tempDir, "gradle.properties").writeText("org.gradle.jvmargs=-Xmx2g")

        // Create a subproject directory to differentiate projectRoot from workspaceRoot
        val projectDir = java.io.File(tempDir, "app").apply { mkdirs() }
        val project = ProjectBuilder.builder().withProjectDir(projectDir).build()
        val workspaceRoot = tempDir.path
        val projectRoot = projectDir.path

        val mainTask = project.tasks.register("mainTask").get()
        val inputFile = java.io.File("$projectRoot/src/main.kt")
        mainTask.inputs.files(inputFile)

        val buildOutputClassifier =
            BuildOutputClassifier(
                listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
        val result =
            getInputsForTask(
                null, mainTask, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)

        assertNotNull(result)
        assertTrue(
            result!!.any { it == includeIgnoredInput("{workspaceRoot}/gradle.properties") },
            "Expected gradle.properties in inputs: $result")
        assertTrue(
            result.any { it == includeIgnoredInput("{projectRoot}/src/main.kt") },
            "Expected src/main.kt in inputs: $result")
      } finally {
        tempDir.deleteRecursively()
      }
    }

    @Test
    fun `getInputsForTask does not include gradle files when they do not exist`() {
      val tempDir =
          java.io.File.createTempFile("workspace", "").apply {
            delete()
            mkdirs()
          }

      try {
        // Don't create any gradle files
        // Create a subproject directory to differentiate projectRoot from workspaceRoot
        val projectDir = java.io.File(tempDir, "app").apply { mkdirs() }
        val project = ProjectBuilder.builder().withProjectDir(projectDir).build()
        val workspaceRoot = tempDir.path
        val projectRoot = projectDir.path

        val mainTask = project.tasks.register("mainTask").get()
        val inputFile = java.io.File("$projectRoot/src/main.kt")
        mainTask.inputs.files(inputFile)

        val buildOutputClassifier =
            BuildOutputClassifier(
                listOf(java.io.File(workspaceRoot, "dist"), java.io.File(workspaceRoot, "build")))
        val result =
            getInputsForTask(
                null, mainTask, projectRoot, workspaceRoot, mutableMapOf(), buildOutputClassifier)

        assertNotNull(result)
        // Should have src/main.kt but no gradle files
        assertTrue(
            result!!.any { it == includeIgnoredInput("{projectRoot}/src/main.kt") },
            "Expected src/main.kt in inputs: $result")
        assertFalse(
            result.any { it.toString().contains("gradle") },
            "Did not expect any gradle files in inputs: $result")
      } finally {
        tempDir.deleteRecursively()
      }
    }
  }

  @Nested
  inner class SubprojectNamingTests {

    @Test
    fun `getNxProjectName returns correct name for root and subprojects`() {
      val rootDir =
          java.io.File.createTempFile("root", "").apply {
            delete()
            mkdirs()
          }
      val appDir = java.io.File(rootDir, "app").apply { mkdirs() }
      val childDir = java.io.File(appDir, "child").apply { mkdirs() }

      try {
        val rootProject = ProjectBuilder.builder().withProjectDir(rootDir).withName("root").build()
        val appProject =
            ProjectBuilder.builder()
                .withParent(rootProject)
                .withProjectDir(appDir)
                .withName("app")
                .build()
        val childProject =
            ProjectBuilder.builder()
                .withParent(appProject)
                .withProjectDir(childDir)
                .withName("child")
                .build()

        assertEquals("root", getNxProjectName(rootProject))
        assertEquals(":app", getNxProjectName(appProject))
        assertEquals(":app:child", getNxProjectName(childProject))
      } finally {
        rootDir.deleteRecursively()
      }
    }

    @Test
    fun `getDependsOnForTask uses buildTreePath for cross-subproject dependencies`() {
      val rootDir =
          java.io.File.createTempFile("root", "").apply {
            delete()
            mkdirs()
          }
      val appDir = java.io.File(rootDir, "app").apply { mkdirs() }
      val libDir = java.io.File(rootDir, "lib").apply { mkdirs() }

      try {
        val rootProject = ProjectBuilder.builder().withProjectDir(rootDir).withName("root").build()
        val appProject =
            ProjectBuilder.builder()
                .withParent(rootProject)
                .withProjectDir(appDir)
                .withName("app")
                .build()
        val libProject =
            ProjectBuilder.builder()
                .withParent(rootProject)
                .withProjectDir(libDir)
                .withName("lib")
                .build()

        java.io.File(appDir, "build.gradle").writeText("// app")
        java.io.File(libDir, "build.gradle").writeText("// lib")

        val libTask = libProject.tasks.register("compileJava").get()
        val appTask = appProject.tasks.register("build").get().apply { dependsOn(libTask) }

        val dependencies = mutableSetOf<Dependency>()
        val dependsOn = getDependsOnForTask(null, appTask, dependencies)

        assertNotNull(dependsOn)
        val libEntry = dependsOn!!.find { it.target == "compileJava" }
        assertNotNull(
            libEntry, "Expected dependsOn entry with target 'compileJava' but got $dependsOn")
        assertNotNull(libEntry!!.projects, "Expected 'projects' field for cross-project dependency")
        assertTrue(
            libEntry.projects!!.contains(":lib"), "Expected project ':lib' in ${libEntry.projects}")
      } finally {
        rootDir.deleteRecursively()
      }
    }

    @Test
    fun `getDependsOnForTask returns multiple entries for different cross-project targets`() {
      val rootDir =
          java.io.File.createTempFile("root", "").apply {
            delete()
            mkdirs()
          }
      val appDir = java.io.File(rootDir, "app").apply { mkdirs() }
      val libDir = java.io.File(rootDir, "lib").apply { mkdirs() }
      val utilDir = java.io.File(rootDir, "util").apply { mkdirs() }

      try {
        val rootProject = ProjectBuilder.builder().withProjectDir(rootDir).withName("root").build()
        val appProject =
            ProjectBuilder.builder()
                .withParent(rootProject)
                .withProjectDir(appDir)
                .withName("app")
                .build()
        val libProject =
            ProjectBuilder.builder()
                .withParent(rootProject)
                .withProjectDir(libDir)
                .withName("lib")
                .build()
        val utilProject =
            ProjectBuilder.builder()
                .withParent(rootProject)
                .withProjectDir(utilDir)
                .withName("util")
                .build()

        java.io.File(appDir, "build.gradle").writeText("// app")
        java.io.File(libDir, "build.gradle").writeText("// lib")
        java.io.File(utilDir, "build.gradle").writeText("// util")

        // Different targets on different projects
        val libClasses = libProject.tasks.register("classes").get()
        val libJar = libProject.tasks.register("jar").get()
        val utilClasses = utilProject.tasks.register("classes").get()

        // app:build depends on lib:classes, lib:jar, and util:classes
        val appTask =
            appProject.tasks.register("build").get().apply {
              dependsOn(libClasses, libJar, utilClasses)
            }

        val dependencies = mutableSetOf<Dependency>()
        val dependsOn = getDependsOnForTask(null, appTask, dependencies)

        assertNotNull(dependsOn, "dependsOn should not be null")
        // Should have 2 entries: "classes" (with lib + util) and "jar" (with lib)
        assertEquals(2, dependsOn!!.size, "Expected 2 dependsOn entries, got $dependsOn")

        val classesEntry = dependsOn.find { it.target == "classes" }
        assertNotNull(classesEntry, "Expected 'classes' target in $dependsOn")
        assertNotNull(classesEntry!!.projects, "Expected projects for classes entry")
        assertTrue(classesEntry.projects!!.contains(":lib"), "Expected :lib in classes projects")
        assertTrue(classesEntry.projects!!.contains(":util"), "Expected :util in classes projects")

        val jarEntry = dependsOn.find { it.target == "jar" }
        assertNotNull(jarEntry, "Expected 'jar' target in $dependsOn")
        assertNotNull(jarEntry!!.projects, "Expected projects for jar entry")
        assertTrue(jarEntry.projects!!.contains(":lib"), "Expected :lib in jar projects")
        assertEquals(1, jarEntry.projects!!.size, "jar should only have 1 project")
      } finally {
        rootDir.deleteRecursively()
      }
    }
  }
}

open class Gradle8ResolveContextStub(private val result: Set<Task>) {
  var receivedTask: Task? = null
  var receivedDependencies: Any? = null

  fun getDependencies(task: Task?, dependencies: Any): Set<Task> {
    receivedTask = task
    receivedDependencies = dependencies
    return result
  }
}

private class PrivateGradle8ResolveContextStub(result: Set<Task>) :
    Gradle8ResolveContextStub(result)

open class Gradle99ResolveContextStub(private val result: Set<Task>) {
  var receivedTask: Task? = null
  var receivedDependencies: TaskDependencyContainer? = null

  fun getDependencies(task: Task?, dependencies: TaskDependencyContainer): Set<Task> {
    receivedTask = task
    receivedDependencies = dependencies
    return result
  }
}

private class PrivateGradle99ResolveContextStub(result: Set<Task>) :
    Gradle99ResolveContextStub(result)

class ThrowingResolveContextStub(private val failure: Throwable) {
  fun getDependencies(task: Task?, dependencies: TaskDependencyContainer): Set<Task> {
    throw failure
  }
}
