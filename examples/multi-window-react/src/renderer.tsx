import { createStore } from '@sovea/mirel/react'
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { TasksStore } from './main'

const useTasks = createStore<TasksStore>('tasks', { initialState: { items: [] } })
const label = location.hash.slice(1)
document.title = `Shared tasks · Window ${label}`

function App() {
  const items = useTasks((state) => state.items)
  const { phase, revision, error } = useTasks.useStatus()
  const ready = phase === 'ready'
  const [title, setTitle] = useState('')
  const [failure, setFailure] = useState('')
  const [pending, setPending] = useState<AbortController | null>(null)

  async function importTask() {
    const controller = new AbortController()
    setFailure('')
    setPending(controller)
    try {
      await useTasks.invoke('importTask', [], { signal: controller.signal })
    } catch (error) {
      if (!controller.signal.aborted) setFailure(String(error))
    } finally {
      setPending(null)
    }
  }

  function addTask() {
    if (!ready || !title.trim()) return
    setFailure('')
    setTitle('')
    useTasks.actions.addTask(title).catch((error) => {
      setTitle((current) => current || title)
      setFailure(String(error))
    })
  }

  return (
    <main data-window={label}>
      <header>
        <strong>Window {label}</strong>
        <span>{ready ? `Revision ${revision}` : phase}</span>
      </header>
      <h1>Shared tasks</h1>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          addTask()
        }}
      >
        <input
          aria-label="New task"
          value={title}
          maxLength={100}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="New task"
        />
        <button type="submit" disabled={!ready || !title.trim()}>
          Add
        </button>
      </form>
      {(error || failure) && <p role="alert">{error?.message || failure}</p>}
      <ul>
        {items.length === 0 && <li>Add a task in either window.</li>}
        {items.map((task) => (
          <li key={task.id}>
            <label>
              <input
                type="checkbox"
                checked={task.done}
                disabled={!ready}
                onChange={() => {
                  setFailure('')
                  useTasks.actions.toggleTask(task.id).catch((error) => setFailure(String(error)))
                }}
              />
              <span>{task.title}</span>
            </label>
          </li>
        ))}
      </ul>
      <footer>
        {pending ? (
          <button type="button" onClick={() => pending.abort()}>
            Cancel import
          </button>
        ) : (
          <button type="button" disabled={!ready} onClick={importTask}>
            Import task (3s)
          </button>
        )}
        <span>
          {items.filter((task) => task.done).length} of {items.length} done
        </span>
      </footer>
    </main>
  )
}

const root = document.getElementById('root')
if (root) createRoot(root).render(<App />)
