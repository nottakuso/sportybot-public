import { useEffect, useRef, useState } from 'react';
import { dashboardJson } from './api';

const DIRECT_MEDIA = /\.(?:m3u8|mp4|webm|ogv)$/i;

function hostAllowed(hostname, allowedHosts) {
  return allowedHosts.some(host => hostname === host || hostname.endsWith(`.${host}`));
}

function sourceFor(value, allowedHosts) {
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !hostname || hostname === 'localhost' || hostname.endsWith('.local')) return null;
  if (DIRECT_MEDIA.test(parsed.pathname)) return { url: parsed.href, playerUrl: parsed.href, kind: 'video', hostname };
  if (!hostAllowed(hostname, allowedHosts)) return null;
  if (hostname === 'youtu.be' || hostname.endsWith('.youtube.com')) {
    const id = hostname === 'youtu.be' ? parsed.pathname.split('/').filter(Boolean)[0] : parsed.searchParams.get('v') || parsed.pathname.match(/^\/(?:live|shorts|embed)\/([^/]+)/)?.[1];
    if (!/^[\w-]{6,20}$/.test(id || '')) return null;
    return { url: parsed.href, playerUrl: `https://www.youtube-nocookie.com/embed/${id}?autoplay=1`, kind: 'website', hostname };
  }
  if (hostname === 'twitch.tv' || hostname.endsWith('.twitch.tv')) {
    const channel = parsed.pathname.split('/').filter(Boolean)[0];
    if (!/^[\w]{1,25}$/.test(channel || '')) return null;
    const player = new URL('https://player.twitch.tv/');
    player.searchParams.set('channel', channel);
    player.searchParams.set('parent', window.location.hostname);
    player.searchParams.set('autoplay', 'true');
    return { url: parsed.href, playerUrl: player.href, kind: 'website', hostname };
  }
  return { url: parsed.href, playerUrl: parsed.href, kind: 'website', hostname };
}

export default function StreamWorkspace({ available, mode, onModeChange, pageActive, onPlaybackChange }) {
  const [allowedHosts, setAllowedHosts] = useState([]);
  const [sources, setSources] = useState([]);
  const [current, setCurrent] = useState(null);
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState(null);
  const [mediaState, setMediaState] = useState('Ready to open a stream');
  const [refresh, setRefresh] = useState(0);
  const videoRef = useRef(null);

  useEffect(() => {
    if (!available) return;
    const controller = new AbortController();
    dashboardJson('/stream-sources', { signal: controller.signal })
      .then(data => {
        if (!controller.signal.aborted) {
          setAllowedHosts(data.allowedHosts);
          setSources(data.sources);
        }
      })
      .catch(error => { if (!controller.signal.aborted) setMessage({ error: true, text: error.message }); });
    return () => controller.abort();
  }, [available]);

  useEffect(() => onPlaybackChange(Boolean(current)), [current, onPlaybackChange]);

  const open = (event, saved) => {
    event?.preventDefault();
    const value = saved?.url ?? url;
    const source = sourceFor(value, allowedHosts);
    if (!source) {
      setMessage({ error: true, text: 'Use an approved HTTPS website or a direct MP4, WebM, OGV, or M3U8 URL.' });
      return;
    }
    setCurrent({ ...source, title: saved?.title || title.trim() || source.hostname });
    setUrl(source.url);
    setTitle(saved?.title ?? title);
    setMediaState('Loading stream…');
    setMessage(null);
    if (!pageActive) window.location.hash = 'stream';
  };

  const save = async () => {
    const source = sourceFor(url, allowedHosts);
    if (!source || !title.trim()) {
      setMessage({ error: true, text: 'Enter a title and open a compatible stream before saving it.' });
      return;
    }
    try {
      const data = await dashboardJson('/stream-sources', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: title.trim(), url: source.url })
      });
      setSources(data.sources);
      setMessage({ text: 'Stream source saved.' });
    } catch (error) {
      setMessage({ error: true, text: error.message });
    }
  };

  const remove = async id => {
    try {
      const data = await dashboardJson(`/stream-sources/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setSources(data.sources);
      setMessage({ text: 'Saved source removed.' });
    } catch (error) {
      setMessage({ error: true, text: error.message });
    }
  };

  const pictureInPicture = async () => {
    try {
      if (!document.pictureInPictureEnabled || !videoRef.current?.requestPictureInPicture) throw new Error('Picture-in-Picture is unavailable for this video in your browser.');
      await videoRef.current.requestPictureInPicture();
    } catch (error) {
      setMessage({ error: true, text: error.message });
    }
  };

  if (!pageActive && !current) return null;
  return (
    <section className={`stream-workspace${pageActive ? '' : ' stream-floating'}`} aria-labelledby="stream-title">
      <header className="stream-heading">
        <div><h2 id="stream-title">Stream</h2><span>{current ? `${current.title} · ${mediaState}` : 'Optional live match viewer'}</span></div>
        {current && <button className="btn btn-danger" type="button" onClick={() => { setCurrent(null); setMediaState('Ready to open a stream'); }}>Close</button>}
      </header>
      {!available ? (
        <p className="staking-notice">Streaming is available on paid plans. <a href="#pricing">View plans</a></p>
      ) : (
        <>
          {pageActive && (
            <form className="stream-form" onSubmit={open}>
              <label className="setting-field">Stream or website URL
                <input className="input-field" type="url" inputMode="url" placeholder="https://…" maxLength={2048} value={url} onChange={event => { setUrl(event.target.value); setMessage(null); }} required />
              </label>
              <label className="setting-field">Title for saving
                <input className="input-field" maxLength={60} placeholder="Match name" value={title} onChange={event => setTitle(event.target.value)} />
              </label>
              <div className="feature-actions">
                <button className="btn btn-primary" type="submit">Open stream</button>
                <button className="btn btn-secondary" type="button" onClick={save}>Save source</button>
              </div>
            </form>
          )}
          {current && (
            <>
              <div className="stream-player" data-kind={current.kind}>
                {current.kind === 'video' ? (
                  <video key={`${current.playerUrl}-${refresh}`} ref={videoRef} src={current.playerUrl} controls autoPlay playsInline disablePictureInPicture={false}
                    onPlaying={() => setMediaState('Playing')} onWaiting={() => setMediaState('Buffering…')}
                    onError={() => setMediaState('This browser could not play the video URL')} />
                ) : (
                  <iframe key={`${current.playerUrl}-${refresh}`} src={current.playerUrl} title={current.title}
                    sandbox="allow-forms allow-scripts allow-presentation allow-popups" allow="autoplay; fullscreen; picture-in-picture"
                    referrerPolicy="no-referrer" onLoad={() => setMediaState('Loaded')} />
                )}
              </div>
              <div className="stream-toolbar">
                {pageActive && ['split', 'dock', 'floating'].map(value => (
                  <button key={value} className={`btn ${mode === value ? 'btn-primary' : 'btn-secondary'}`} type="button" onClick={() => onModeChange(value)}>
                    {value === 'split' ? 'Split view' : value === 'dock' ? 'Docked' : 'Floating'}
                  </button>
                ))}
                <button className="btn btn-secondary" type="button" onClick={() => setRefresh(value => value + 1)}>Refresh</button>
                {current.kind === 'video' && <button className="btn btn-secondary" type="button" onClick={pictureInPicture}>Picture-in-Picture</button>}
                <a className="btn btn-secondary" href={current.url} target="_blank" rel="noopener noreferrer">Open in new tab</a>
              </div>
              {current.kind === 'website' && <p className="stream-help">Some providers block embedded viewing. Use “Open in new tab” when the player refuses to load. Native Picture-in-Picture depends on the provider.</p>}
            </>
          )}
          {pageActive && sources.length > 0 && (
            <div className="stream-sources">
              <h3>Saved sources</h3>
              {sources.map(source => (
                <div key={source.id} className="stream-source-row">
                  <button type="button" onClick={event => open(event, source)}><strong>{source.title}</strong><span>{new URL(source.url).hostname}</span></button>
                  <button className="btn btn-danger" type="button" onClick={() => void remove(source.id)}>Remove</button>
                </div>
              ))}
            </div>
          )}
          {pageActive && <p className="stream-help">Approved websites: {allowedHosts.join(', ') || 'loading…'}. Direct video links are also supported. Use streams you are authorized to watch.</p>}
          {message && <p className={message.error ? 'feature-error' : 'feature-success'} role={message.error ? 'alert' : 'status'}>{message.text}</p>}
        </>
      )}
    </section>
  );
}
