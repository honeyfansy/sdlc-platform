/**
 * FileArtifactStorage — 产物存储 seam 的 Provider（实现类）之二：Node fs 落盘。
 *
 * 文件布局：`<root>/artifacts/<artifactId>`，`root` 默认取系统临时目录
 * （`os.tmpdir()/dlc-artifact-storage`），刻意不落在 repo 工作区，运行产物不污染 git
 * （本包不新增 ignore 规则也能保证干净）。如需换目录，改 `DEFAULT_ROOT` 即可。
 *
 * put 写前确保 `artifacts/` 目录存在（mkdir recursive）；resolve 按 artifactId 读回，
 * 文件不存在（ENOENT）时 resolve undefined（与 memory Provider 的缺失语义一致）。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ArtifactStorageRuntime } from './definition.js'

/** 默认存储根目录：系统临时目录（不在 git 工作区内）。 */
const DEFAULT_ROOT = join(tmpdir(), 'dlc-artifact-storage')

export class FileArtifactStorage extends ArtifactStorageRuntime {
  private readonly root = DEFAULT_ROOT

  override provider(): string {
    return 'file'
  }

  override async put(artifact: { artifactId: string; content: string }): Promise<void> {
    const dir = join(this.root, 'artifacts')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, artifact.artifactId), artifact.content, 'utf8')
  }

  override async resolve(artifactId: string): Promise<string | undefined> {
    try {
      return await readFile(join(this.root, 'artifacts', artifactId), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }
}

export default FileArtifactStorage
