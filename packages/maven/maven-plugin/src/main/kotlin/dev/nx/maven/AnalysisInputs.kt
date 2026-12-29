package dev.nx.maven

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import org.apache.maven.execution.MavenExecutionRequest
import org.apache.maven.model.Profile
import org.apache.maven.project.MavenProject
import java.io.File
import java.util.Properties
import java.util.TreeSet

/**
 * The files and directories an analysis depended on, whether or not they exist.
 */
class AnalysisInputs(private val localRepository: File, private val properties: Properties = Properties()) {
  private val paths = TreeSet<String>()
  private val directories = TreeSet<String>()

  fun addFile(file: File?) {
    file?.let { paths.add(it.absolutePath) }
  }

  /** What Maven and the JDK read before they load any project. */
  fun addInstallation(request: MavenExecutionRequest, workspaceRoot: File) {
    listOf(
      request.userSettingsFile, request.globalSettingsFile,
      request.userToolchainsFile, request.globalToolchainsFile
    ).forEach(::addFile)

    val configurationFiles = listOf("extensions.xml", "maven.properties", "maven-user.properties", "maven-system.properties")
    listOfNotNull(request.userSettingsFile?.parentFile, request.globalSettingsFile?.parentFile)
      .forEach { directory -> configurationFiles.forEach { addFile(File(directory, it)) } }

    System.getProperty("maven.home")?.let { addDirectory(File(it, "lib")) }
    System.getProperty("java.home")?.let { addFile(File(it, "release")) }
    System.getProperty("user.home")?.let { addFile(File(it, ".mavenrc")) }

    addFile(File(workspaceRoot, "mvnw"))
    addFile(File(workspaceRoot, "mvnw.cmd"))

    // Maven takes the closest .mvn at or above the directory it runs in.
    for (directory in generateSequence(workspaceRoot) { it.parentFile }) {
      val configuration = File(directory, ".mvn")
      addTree(configuration) { true }
      if (configuration.isDirectory) break
    }
  }

  fun addProjects(projects: List<MavenProject>, settingsProfiles: List<Profile> = emptyList()) {
    // Reported by path. Their copies in the repository only change on `mvn install`.
    val workspaceModels = projects.flatMap { project -> generateSequence(project) { it.parent } }
      .filter { it.file != null }
      .mapTo(HashSet()) { Triple(it.groupId, it.artifactId, it.version) }
    projects.forEach { addProject(it, settingsProfiles, workspaceModels) }
  }

  private fun addProject(
    project: MavenProject,
    settingsProfiles: List<Profile>,
    workspaceModels: Set<Triple<String, String, String>>
  ) {
    addProfileFiles(settingsProfiles, project.basedir)

    for (ancestor in generateSequence(project) { it.parent }) {
      addFile(ancestor.file ?: pomInRepository(ancestor.groupId, ancestor.artifactId, ancestor.version))
      addProfileFiles(ancestor.originalModel?.profiles.orEmpty(), project.basedir)
      addParentCandidate(ancestor)

      // An imported BOM is only visible as the source of what it manages.
      ancestor.model?.dependencyManagement?.dependencies.orEmpty()
        .mapNotNull { it.getLocation("")?.source?.modelId }
        .distinct()
        .map { it.split(":") }
        .filter { it.size >= 3 }
        .map { Triple(it.first(), it[1], it.last()) }
        .filterNot { it in workspaceModels }
        .forEach { (groupId, artifactId, version) -> addFile(pomInRepository(groupId, artifactId, version)) }
    }

    project.testCompileSourceRoots.orEmpty().forEach { root ->
      addTree(File(root.toString())) { it.extension == "java" }
    }
  }

  fun addExternalDependency(dependency: ExternalMavenDependency) {
    dependency.artifactFile?.let { addFile(File("${it.absolutePath}.sha1")) }
    dependency.version?.let { addFile(pomInRepository(dependency.groupId, dependency.artifactId, it)) }
  }

  fun toJson(): JsonObject = JsonObject().apply {
    add("paths", JsonArray().also { array -> paths.forEach(array::add) })
    add("directories", JsonArray().also { array -> directories.forEach(array::add) })
  }

  private fun addDirectory(directory: File) {
    if (directory.isDirectory) directories.add(directory.absolutePath) else addFile(directory)
  }

  private fun addTree(root: File, includes: (File) -> Boolean) {
    if (!root.isDirectory) return addFile(root)
    root.walkTopDown().forEach { if (it.isDirectory) addDirectory(it) else if (includes(it)) addFile(it) }
  }

  /** A parent found in a repository was first looked for at its relative path. */
  private fun addParentCandidate(project: MavenProject) {
    if (project.parent == null || project.parent.file != null) return
    val relativePath = project.originalModel?.parent?.relativePath?.takeIf { it.isNotEmpty() } ?: return
    val candidate = File(project.basedir ?: return, relativePath).normalize()
    addFile(candidate)
    if (candidate.isDirectory) addFile(File(candidate, "pom.xml"))
  }

  private fun addProfileFiles(profiles: List<Profile>, basedir: File?) {
    profiles.mapNotNull { it.activation?.file }
      .flatMap { listOf(it.exists, it.missing) }
      .filterNot { it.isNullOrEmpty() }
      .forEach { path ->
        val file = File(interpolate(path, basedir))
        addFile(if (file.isAbsolute || basedir == null) file else File(basedir, file.path))
      }
  }

  private fun interpolate(path: String, basedir: File?): String =
    Regex("""\$\{([^}]+)}""").replace(path) { match ->
      when (val name = match.groupValues[1]) {
        "basedir", "project.basedir" -> basedir?.path
        else -> properties.getProperty(name)
      } ?: match.value
    }

  private fun pomInRepository(groupId: String, artifactId: String, version: String): File =
    File(localRepository, "${groupId.replace('.', '/')}/$artifactId/$version/$artifactId-$version.pom")
}
