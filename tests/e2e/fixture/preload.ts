import { createBridge } from '@sovea/mirel/preload'
import { contextBridge } from 'electron'

contextBridge.exposeInMainWorld('api', {
  mirel: createBridge(),
})
