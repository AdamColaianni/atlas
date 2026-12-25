/**
 * The webview's private storage for tests, under Node: enough of OPFS for
 * SQLite's `opfs-sahpool` layer. Each file keeps two versions, what was
 * written and what was flushed, so a test can cut the power: everything not
 * flushed is gone. A file has one open handle at a time, as in a webview.
 * Test support only: nothing here is in the app.
 */
class FakeFile {
  written = new Uint8Array(0);
  flushed = new Uint8Array(0);
  held = false;
}

export class FakeStorage {
  readonly files = new Map<string, FakeFile>();
  readonly directories = new Set<string>();
  /** What goes on when a Worker ends (a forced stop, a reload): its handles are let go. With `power`, what was not flushed is lost too. */
  end(how: 'killed' | 'power'): void {
    for (const file of this.files.values()) {
      file.held = false;
      if (how === 'power') file.written = file.flushed.slice();
    }
    this.generation++;
    this.cutAfter = Infinity;
  }
  generation = 0;
  /** So many more flushes reach the disk; then the Worker has ended. */
  cutAfter = Infinity;

  /** Makes this storage the one `navigator.storage` names. */
  install(): void {
    const storage = this;
    class FileSystemHandle {
      readonly kind: 'file' | 'directory';
      readonly name: string;
      readonly path: string;
      constructor(kind: 'file' | 'directory', name: string, path: string) {
        this.kind = kind;
        this.name = name;
        this.path = path;
      }
    }
    class FileSystemFileHandle extends FileSystemHandle {
      async getFile(): Promise<Blob> {
        const file = storage.files.get(this.path);
        if (file === undefined) throw new DOMException('No such file.', 'NotFoundError');
        return new Blob([file.written.slice()]);
      }
      async createSyncAccessHandle(): Promise<unknown> {
        const file = storage.files.get(this.path);
        if (file === undefined) throw new DOMException('No such file.', 'NotFoundError');
        if (file.held) throw new DOMException('The file is held.', 'NoModificationAllowedError');
        file.held = true;
        const born = storage.generation;
        const alive = (): void => {
          if (storage.generation !== born) throw new Error('This Worker has ended.');
        };
        return {
          read(into: Uint8Array, { at = 0 } = {}): number {
            alive();
            const part = file.written.subarray(at, at + into.byteLength);
            new Uint8Array(into.buffer, into.byteOffset, into.byteLength).set(part);
            return part.length;
          },
          write(from: Uint8Array, { at = 0 } = {}): number {
            alive();
            const bytes = new Uint8Array(from.buffer, from.byteOffset, from.byteLength);
            const next = new Uint8Array(Math.max(file.written.length, at + bytes.length));
            next.set(file.written);
            next.set(bytes, at);
            file.written = next;
            return bytes.length;
          },
          truncate(size: number): void {
            alive();
            const next = new Uint8Array(size);
            next.set(file.written.subarray(0, size));
            file.written = next;
          },
          getSize: (): number => file.written.length,
          flush(): void {
            alive();
            if (storage.cutAfter-- <= 0) throw new Error('The power is gone.');
            file.flushed = file.written.slice();
          },
          close(): void {
            if (storage.generation === born) file.held = false;
          },
        };
      }
    }
    class FileSystemDirectoryHandle extends FileSystemHandle {
      async getDirectoryHandle(name: string, { create = false } = {}): Promise<FileSystemDirectoryHandle> {
        const path = `${this.path}${name}/`;
        if (create) storage.directories.add(path);
        else if (!storage.directories.has(path)) throw new DOMException('No such directory.', 'NotFoundError');
        return new FileSystemDirectoryHandle('directory', name, `${this.path}${name}/`);
      }
      async getFileHandle(name: string, { create = false } = {}): Promise<FileSystemFileHandle> {
        const path = this.path + name;
        if (!storage.files.has(path)) {
          if (!create) throw new DOMException('No such file.', 'NotFoundError');
          storage.files.set(path, new FakeFile());
        }
        return new FileSystemFileHandle('file', name, path);
      }
      async removeEntry(name: string): Promise<void> {
        for (const [path, file] of [...storage.files]) {
          if (path !== this.path + name && !path.startsWith(`${this.path}${name}/`)) continue;
          if (file.held) throw new DOMException('The file is held.', 'NoModificationAllowedError');
          storage.files.delete(path);
        }
      }
      async *[Symbol.asyncIterator](): AsyncGenerator<[string, FileSystemFileHandle]> {
        for (const path of [...storage.files.keys()]) {
          const name = path.slice(this.path.length);
          if (path.startsWith(this.path) && !name.includes('/')) yield [name, new FileSystemFileHandle('file', name, path)];
        }
      }
    }
    Object.assign(globalThis, { FileSystemHandle, FileSystemFileHandle, FileSystemDirectoryHandle });
    Object.defineProperty(globalThis.navigator, 'storage', { configurable: true, value: { getDirectory: async () => new FileSystemDirectoryHandle('directory', '', '/') } });
  }
}
