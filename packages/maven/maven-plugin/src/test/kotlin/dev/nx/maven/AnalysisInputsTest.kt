package dev.nx.maven

import org.apache.maven.model.Activation
import org.apache.maven.model.ActivationFile
import org.apache.maven.model.Dependency
import org.apache.maven.model.DependencyManagement
import org.apache.maven.model.InputLocation
import org.apache.maven.model.InputSource
import org.apache.maven.model.Model
import org.apache.maven.model.Parent
import org.apache.maven.model.Profile
import org.apache.maven.execution.DefaultMavenExecutionRequest
import org.apache.maven.project.MavenProject
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File
import java.util.Properties
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class AnalysisInputsTest {

  @TempDir
  lateinit var root: File

  private val repository get() = File(root, "repository")

  private fun project(artifactId: String, pom: File?, configure: Model.() -> Unit = {}): MavenProject {
    val model = Model().apply {
      groupId = "com.example"
      this.artifactId = artifactId
      version = "1.0"
      configure()
    }
    return MavenProject(model).apply {
      originalModel = model
      if (pom != null) file = pom
    }
  }

  private fun AnalysisInputs.reported(key: String): List<String> =
    toJson().getAsJsonArray(key).map { it.asString }

  private fun Model.manages(vararg sources: String) {
    dependencyManagement = DependencyManagement().apply {
      sources.forEach { source ->
        addDependency(Dependency().apply {
          setLocation("", InputLocation(1, 1, InputSource().apply { modelId = source }))
        })
      }
    }
  }

  private fun profileActivatedBy(exists: String) = Profile().apply {
    activation = Activation().apply { file = ActivationFile().apply { this.exists = exists } }
  }

  @Test
  fun `reports the poms of workspace and repository parents`() {
    val app = project("app", File(root, "app/pom.xml"))
    app.parent = project("parent", File(root, "pom.xml"))
    app.parent.parent = project("corporate", null)

    val paths = AnalysisInputs(repository).apply { addProjects(listOf(app)) }.reported("paths")

    assertTrue(File(root, "app/pom.xml").path in paths)
    assertTrue(File(root, "pom.xml").path in paths)
    assertTrue(File(repository, "com/example/corporate/1.0/corporate-1.0.pom").path in paths)
  }

  @Test
  fun `reports where a repository parent was looked for first`() {
    val app = project("app", File(root, "app/pom.xml")) {
      parent = Parent().apply { relativePath = "../pom.xml" }
    }
    app.parent = project("corporate", null)

    val paths = AnalysisInputs(repository).apply { addProjects(listOf(app)) }.reported("paths")

    assertTrue(File(root, "pom.xml").path in paths)
  }

  @Test
  fun `reports imported BOMs by the source of what they manage`() {
    val app = project("app", File(root, "pom.xml")) { manages("org.boms:bom:2.0") }

    val paths = AnalysisInputs(repository).apply { addProjects(listOf(app)) }.reported("paths")

    assertTrue(File(repository, "org/boms/bom/2.0/bom-2.0.pom").path in paths)
  }

  @Test
  fun `leaves out repository copies of the workspace's own poms`() {
    val app = project("app", File(root, "app/pom.xml")) {
      manages("com.example:parent:1.0", "com.example:bom:pom:1.0", "com.example:parent:0.9")
    }
    app.parent = project("parent", File(root, "pom.xml")) { manages("com.example:parent:1.0") }
    val bom = project("bom", File(root, "bom/pom.xml"))

    val paths = AnalysisInputs(repository).apply { addProjects(listOf(app, bom)) }.reported("paths")

    assertEquals(
      listOf(File(repository, "com/example/parent/0.9/parent-0.9.pom").path),
      paths.filter { it.startsWith(repository.path) }
    )
    assertTrue(File(root, "pom.xml").path in paths)
    assertTrue(File(root, "bom/pom.xml").path in paths)
  }

  @Test
  fun `resolves a parent profile's file against the project that inherits it`() {
    val app = project("app", File(root, "app/pom.xml"))
    app.parent = project("parent", File(root, "pom.xml")) {
      profiles = listOf(profileActivatedBy("\${basedir}/one.flag"), profileActivatedBy("two.flag"), profileActivatedBy("\${flags}/three.flag"))
    }
    val flags = File(root, "flags").path
    val inputs = AnalysisInputs(repository, Properties().apply { setProperty("flags", flags) })

    val paths = inputs.apply { addProjects(listOf(app)) }.reported("paths")

    assertTrue(File(root, "app/one.flag").path in paths)
    assertTrue(File(root, "app/two.flag").path in paths)
    assertTrue(File(flags, "three.flag").path in paths)
  }

  @Test
  fun `reports test sources and the directories searched for them`() {
    val sources = File(root, "src/test/java")
    val test = File(sources, "a/AppTest.java").apply { parentFile.mkdirs(); writeText("") }
    val other = File(sources, "a/data.txt").apply { writeText("") }
    val app = project("app", File(root, "pom.xml")).apply {
      addTestCompileSourceRoot(sources.path)
      addTestCompileSourceRoot(File(root, "missing").path)
    }

    val inputs = AnalysisInputs(repository).apply { addProjects(listOf(app)) }

    assertEquals(listOf(sources.path, test.parent), inputs.reported("directories"))
    assertTrue(test.path in inputs.reported("paths"))
    assertTrue(File(root, "missing").path in inputs.reported("paths"))
    assertFalse(other.path in inputs.reported("paths"))
  }

  @Test
  fun `reports settings that do not exist and the closest maven configuration`() {
    val workspace = File(root, "nested/workspace").apply { mkdirs() }
    val config = File(root, ".mvn/maven.config").apply { parentFile.mkdirs(); writeText("") }
    val settings = File(root, "home/settings.xml")
    val request = DefaultMavenExecutionRequest().apply { userSettingsFile = settings }

    val paths = AnalysisInputs(repository).apply { addInstallation(request, workspace) }.reported("paths")

    assertTrue(settings.path in paths)
    assertTrue(File(settings.parentFile, "extensions.xml").path in paths)
    assertTrue(File(workspace, ".mvn").path in paths)
    assertTrue(config.path in paths)
    assertFalse(File(root.parentFile, ".mvn").path in paths)
  }

  @Test
  fun `reports the checksum and pom read for an external dependency`() {
    val jar = File(repository, "org/lib/lib/3.0/lib-3.0.jar")

    val paths = AnalysisInputs(repository)
      .apply { addExternalDependency(ExternalMavenDependency("org.lib", "lib", "3.0", "compile", jar)) }
      .reported("paths")

    assertEquals(listOf("${jar.path}.sha1", File(jar.parentFile, "lib-3.0.pom").path).sorted(), paths)
  }
}
