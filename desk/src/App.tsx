import { useEffect, useState } from 'react';
import { BrowserRouter, HashRouter, Link, Route, Routes } from 'react-router-dom';
import { api, errorText } from './api/client';
import { ErrorLine, Loading } from './components/bits';
import { Layout } from './components/Layout';
import { Logo } from './components/Logo';
import { LiveProvider } from './live/store';
import { UiProvider } from './lib/ui';
import { Deck } from './pages/Deck';
import { Home } from './pages/Home';
import { ItemPage } from './pages/Item';
import { Launch } from './pages/Launch';
import { Login } from './pages/Login';
import { ProjectDetail, Projects } from './pages/Projects';
import { Runs } from './pages/Runs';
import { Settings } from './pages/Settings';
import { Since } from './pages/Since';
import { Team } from './pages/Team';

// The box serves the desk with an SPA fallback, so real paths work there. The
// demo build may sit on any static host, so it keeps the route after a #.
const Router = import.meta.env.VITE_DEMO === '1' ? HashRouter : BrowserRouter;

export function App() {
  return (
    <Router>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route element={<Shell />}>
          <Route index element={<Home />} />
          <Route path="deck" element={<Deck />} />
          <Route path="since" element={<Since />} />
          <Route path="items/:id" element={<ItemPage />} />
          <Route path="launch" element={<Launch />} />
          <Route path="projects" element={<Projects />} />
          <Route path="projects/:id" element={<ProjectDetail />} />
          <Route path="team" element={<Team />} />
          <Route path="runs" element={<Runs />} />
          <Route path="settings" element={<Settings />} />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </Router>
  );
}

// Everything behind the login: checks the session once (a 401 goes to /login),
// then starts the live feed and draws the frame.
function Shell() {
  const [ok, setOk] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const check = () => { setError(null); api.me().then(() => setOk(true), err => setError(errorText(err))); };
  useEffect(check, []);
  if (!ok) {
    return (
      <div className="boot">
        <Logo size={48} title="" />
        {error ? <ErrorLine error={error} retry={check} /> : <Loading what="Opening the desk" />}
      </div>
    );
  }
  return (
    <UiProvider>
      <LiveProvider>
        <Layout />
      </LiveProvider>
    </UiProvider>
  );
}

function NotFound() {
  return <div className="empty-page"><p>Nothing here.</p><Link className="btn" to="/">Home</Link></div>;
}
