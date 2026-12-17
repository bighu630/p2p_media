import { useEffect, useState } from 'react';
import { Navbar } from './components/Navbar';
import { HomePage } from './pages/HomePage';
import { WatchPage } from './pages/WatchPage';
import { AdminPage } from './pages/AdminPage';

export function App() {
  const [path, setPath] = useState(() => window.location.pathname || '/');

  useEffect(() => {
    const onPop = () => setPath(window.location.pathname || '/');
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigate = (nextPath: string) => {
    if (nextPath !== path) {
      window.history.pushState({}, '', nextPath);
      setPath(nextPath);
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
  };

  const watchMatch = path.match(/^\/watch\/([a-zA-Z0-9_-]+)/);

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      <Navbar currentPath={path} onNavigate={navigate} />
      <main>
        {watchMatch ? (
          <WatchPage channelId={watchMatch[1]} onNavigate={navigate} />
        ) : path.startsWith('/admin') ? (
          <AdminPage onNavigate={navigate} />
        ) : (
          <HomePage onNavigate={navigate} />
        )}
      </main>
    </div>
  );
}

export default App;
