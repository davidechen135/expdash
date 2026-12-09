import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import './index.css'
import { Layout } from './components/Layout'
import { Overview } from './pages/Overview'
import { ServerDetail } from './pages/ServerDetail'
import { Settings } from './pages/Settings'
import { Results } from './pages/Results'
import { ExperimentPage, Experiments } from './pages/Experiments'
import { NotesPage } from './pages/NotesPage'
import { Runs } from './pages/Runs'
import { RunDetail } from './pages/RunDetail'
import { ModelDetail, Models } from './pages/Models'
import { FileView, Projects } from './pages/Projects'
import { BoardPage, Boards } from './pages/Boards'
import { AssistantPage } from './pages/AssistantPage'
import { Queue } from './pages/Queue'

/** Old /compare links (bookmarks, notes) open the results page. */
function LegacyCompare() {
  const { search } = useLocation()
  return <Navigate to={`/results${search || '?tab=compare'}`} replace />
}

const qc = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={qc}>
      <BrowserRouter>
        <Routes>
          <Route element={<Layout />}>
            <Route index element={<Overview />} />
            <Route path="assistant" element={<AssistantPage />} />
            <Route path="queue" element={<Queue />} />
            <Route path="boards" element={<Boards />} />
            <Route path="boards/:id" element={<BoardPage />} />
            <Route path="servers/:name" element={<ServerDetail />} />
            <Route path="runs" element={<Runs />} />
            <Route path="runs/detail" element={<RunDetail />} />
            <Route path="results" element={<Results />} />
            <Route path="compare" element={<LegacyCompare />} />
            <Route path="experiments" element={<Experiments />} />
            <Route path="experiments/:id" element={<ExperimentPage />} />
            <Route path="notes" element={<NotesPage />} />
            <Route path="projects" element={<Projects />} />
            <Route path="models" element={<Models />} />
            <Route path="models/detail" element={<ModelDetail />} />
            <Route path="files" element={<FileView />} />
            <Route path="settings" element={<Settings />} />
            <Route path="*" element={<Overview />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
)
