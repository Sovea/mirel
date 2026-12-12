import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { configureMain, createStore, getActionContext } from '@sovea/mirel/main'
import { BrowserWindow, app } from 'electron'

const currentDir = dirname(fileURLToPath(import.meta.url))
const page = join(currentDir, '../index.html')
const pageUrl = pathToFileURL(page).href

interface Task {
  id: string
  title: string
  done: boolean
}

const tasksStore = createStore('tasks', {
  state: { items: [] as Task[] },
  actions: (set) => {
    function addTask(title: string) {
      if (typeof title !== 'string' || !title.trim() || title.length > 100) {
        throw new Error('Enter a task of 1 to 100 characters.')
      }
      const task = { id: randomUUID(), title: title.trim(), done: false }
      set((draft) => {
        draft.items.unshift(task)
      })
    }

    return {
      addTask,
      toggleTask(id: string) {
        set((draft) => {
          const task = draft.items.find((item) => item.id === id)
          if (task) task.done = !task.done
        })
      },
      async importTask() {
        // Simulate cancellable work. Only the completed import changes shared state.
        await delay(3000, undefined, { signal: getActionContext().signal })
        addTask('Review imported notes')
      },
    }
  },
})

export type TasksStore = typeof tasksStore

function createWindow(label: 'A' | 'B', x: number) {
  const win = new BrowserWindow({
    width: 424,
    height: 376,
    useContentSize: true,
    autoHideMenuBar: true,
    x,
    y: 100,
    webPreferences: {
      preload: join(currentDir, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  void win.loadFile(page, { hash: label })
}

app.whenReady().then(() => {
  const runtime = configureMain({
    authorize: ({ url }) => url === `${pageUrl}#A` || url === `${pageUrl}#B`,
  })

  createWindow('A', 80)
  createWindow('B', 528)
  app.on('will-quit', () => runtime.dispose())
})

app.on('window-all-closed', () => app.quit())
