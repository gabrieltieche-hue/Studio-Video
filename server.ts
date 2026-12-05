import express, { NextFunction, Request, Response } from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import fs from 'fs';
import { randomBytes, timingSafeEqual } from 'crypto';
import { spawnSync } from 'child_process';
import { chromium } from 'playwright';
import { fileURLToPath } from 'url';
import {
  initStorage,
  saveProject,
  getProject,
  getAllProjects,
  deleteProject,
  STORAGE_DIR,
  TAKES_DIR,
  RENDERS_DIR,
  PROJECTS_DIR,
  COMPONENTS_DIR,
  STYLES_DIR,
  ShortProject,
  FeedbackItem,
  MotionComponent,
  WhisperWord,
  SourceVideo
} from './src/server/storageManager.ts';
import {
  probeVideo,
  extractThumbnail,
  generateContactSheet,
  getAvailableTakes,
  saveUploadedVideo,
  downloadRemoteVideo,
  startRenderShort,
  detectAndRemoveSilences,
  prepareShortMedia,
  extractAudioAndTranscribe,
  captureMotionComponentAsset,
  getJob,
  saveJob,
  type RenderJob
} from './src/server/ffmpegEngine.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;

initStorage();

app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));

const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean);
const production = process.env.NODE_ENV === 'production';

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!production) {
    res.header('Access-Control-Allow-Origin', '*');
  } else if (origin && allowedOrigins.includes(origin)) {
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Vary', 'Origin');
  }
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, X-File-Name');
  res.header('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.get('/healthz', (_req, res) => res.json({ status: 'ok' }));

const mediaTokens = new Map<string, { path: string; expiresAt: number }>();
function issueMediaToken(relPath: string): string {
  const now = Date.now();
  for (const [k, v] of mediaTokens.entries()) {
    if (v.expiresAt <= now) mediaTokens.delete(k);
  }
  const token = randomBytes(18).toString('hex');
  mediaTokens.set(token, { path: relPath, expiresAt: now + 10 * 60 * 1000 });
  return token;
}

function getPublicBaseUrl(): string {
  return (process.env.PUBLIC_APP_URL || process.env.APP_URL || '').replace(/\/$/, '');
}

const asyncHandler = (fn: (req: Request, res: Response) => Promise<any>) =>
  (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res)).catch((err: any) => {
      const message = err?.message || 'Erreur serveur inattendue.';
      const status = /introuvable|absent/i.test(message) ? 404 : 400;
      if (!res.headersSent) res.status(status).json({ error: message });
      else next(err);
    });
  };

app.use((req, res, next) => {
  const publicPaths = new Set(['/healthz', '/openapi.json', '/api/openapi.json', '/.well-known/openapi.json']);
  const protectedPath = req.path.startsWith('/api/') || req.path === '/mcp' ||
    req.path === '/sse' || req.path.startsWith('/mcp/') ||
    req.path.startsWith('/takes/') || req.path.startsWith('/renders/') ||
    req.path.startsWith('/storage/');
  if (!production || !protectedPath || publicPaths.has(req.path)) return next();
  const qToken = typeof req.query.media_token === 'string' ? req.query.media_token : '';
  if (qToken && req.path.startsWith('/renders/')) {
    const entry = mediaTokens.get(qToken);
    if (entry && entry.expiresAt > Date.now() && entry.path === req.path) {
      return next();
    }
  }

  const expected = process.env.STUDIO_API_KEY || '';
  if (expected.length < 32) {
    return res.status(503).json({ error: 'Production access is disabled: configure STUDIO_API_KEY (at least 32 characters) in the secret manager.' });
  }
  const authorization = req.header('authorization') || '';
  const bearer = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  const cookie = (req.headers.cookie || '').split(';').map(item => item.trim()).find(item => item.startsWith('studio_session='));
  const candidate = bearer || (cookie ? decodeURIComponent(cookie.slice('studio_session='.length)) : '');
  const left = Buffer.from(candidate);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) {
    return res.status(401).json({ error: 'Authentification requise. Fournissez la clé Video Agent Studio.' });
  }
  if (bearer && !cookie) {
    res.setHeader('Set-Cookie', `studio_session=${encodeURIComponent(expected)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=43200`);
  }
  next();
});

app.use('/takes', express.static(TAKES_DIR));
app.use('/renders', express.static(RENDERS_DIR));
app.use('/storage', express.static(STORAGE_DIR));

const initialMotionComponents: Record<string, MotionComponent> = {
  'comp-rocket': {
    id: 'comp-rocket',
    name: 'Fusée en Décollage',
    description: 'Fusée spatiale 2D avec traînée de particules et vibration d\'accélération',
    width: 1080,
    height: 1080,
    fps: 30,
    hasAlpha: true,
    tRange: [0, 1],
    code: `// Animation Fusée pilotée par window.setT(t) [0 -> 1]
window.setT = function(t) {
  const rocket = document.getElementById('rocket-body');
  const flame = document.getElementById('rocket-flame');
  if (!rocket) return;
  const posY = 500 - (t * 600);
  const shake = Math.sin(t * 80) * (3 * (1 - t));
  rocket.style.transform = \`translate3d(\${shake}px, \${posY}px, 0)\`;
  if (flame) {
    const scaleY = 0.8 + Math.sin(t * 50) * 0.4;
    flame.style.transform = \`scaleY(\${scaleY})\`;
  }
};`
  },
  'comp-chart': {
    id: 'comp-chart',
    name: 'Graphique Boursier Exponentiel',
    description: 'Courbe de croissance avec barres dynamiques et badge de pourcentage',
    width: 1080,
    height: 960,
    fps: 30,
    hasAlpha: true,
    tRange: [0, 1],
    code: `// Animation Graphique pilotée par window.setT(t)
window.setT = function(t) {
  const bars = document.querySelectorAll('.chart-bar');
  const badge = document.getElementById('stat-badge');
  bars.forEach((bar, index) => {
    const progress = Math.min(1, Math.max(0, (t * 1.5) - (index * 0.15)));
    const targetHeight = [35, 52, 70, 95, 140, 210][index] || 100;
    (bar as HTMLElement).style.height = \`\${progress * targetHeight}px\`;
  });
  if (badge) {
    const val = Math.round(t * 342);
    badge.innerText = \`+\${val}%\`;
  }
};`
  },
  'comp-neural': {
    id: 'comp-neural',
    name: 'Réseau de Neurones Vivant',
    description: 'Noeuds connectés avec impulsions lumineuses le long des synapses',
    width: 1080,
    height: 960,
    fps: 30,
    hasAlpha: true,
    tRange: [0, 1],
    code: `// Animation Réseau de Neurones
window.setT = function(t) {
  const synapses = document.querySelectorAll('.synapse-line');
  synapses.forEach((line, i) => {
    const offset = (t * 100 + i * 25) % 100;
    (line as HTMLElement).style.strokeDashoffset = \`\${-offset}\`;
  });
};`
  }
};

function ensureStarterMotionComponents() {
  fs.mkdirSync(COMPONENTS_DIR, { recursive: true });
  for (const comp of Object.values(initialMotionComponents)) {
    const file = path.join(COMPONENTS_DIR, `${comp.name}.html`);
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, comp.code, 'utf-8');
    }
  }
}
ensureStarterMotionComponents();

const MCP_TOOLS = [
  {
    name: 'studio_status',
    description: 'Vérifier l\'état complet du studio (moteur de rendu, Whisper, stockage, ffmpeg, jobs en cours)',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'list_source_videos',
    description: 'Lister les vidéos sources disponibles dans le dossier VideoAgentStudio/takes',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'download_source_video',
    description: 'Télécharger une vidéo source depuis une URL autorisée (ou importer dans takes/)',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL de la vidéo source publique ou autorisée' },
        filename: { type: 'string', description: 'Nom de fichier cible sous VideoAgentStudio/takes/' }
      },
      required: ['url']
    }
  },
  {
    name: 'create_short_project',
    description: 'Créer un nouveau projet de Short (Mode A Faceless Explainer ou Mode B Split-Screen Clips)',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Identifiant court (ex: short-ia-monteur)' },
        title: { type: 'string', description: 'Titre du projet' },
        mode: { type: 'string', enum: ['faceless_explainer', 'split_screen_clips'], description: 'Format de production' },
        platform: { type: 'string', enum: ['instagram', 'tiktok', 'youtube_shorts'], description: 'Plateforme cible' },
        source_video: { type: 'string', description: 'Nom de la vidéo source dans takes/ (pour Mode B)' }
      },
      required: ['slug', 'title', 'mode']
    }
  },
  {
    name: 'transcribe_short',
    description: 'Transcrire la vidéo ou l\'audio avec Whisper mot par mot (FR, EN, ES, DE, IT, PT)',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'ID ou slug du projet' },
        language: { type: 'string', enum: ['fr', 'en', 'es', 'de', 'it', 'pt'], default: 'fr' }
      },
      required: ['project_id']
    }
  },
  {
    name: 'read_short_transcript',
    description: 'Lire la transcription complète avec les timecodes mot par mot et les coupures',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'ID ou slug du projet' }
      },
      required: ['project_id']
    }
  },
  {
    name: 'prepare_short',
    description: 'Préparer la timeline, couper les silences, normaliser la voix et préparer les rushs',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'ID ou slug du projet' },
        cut_silences: { type: 'boolean', default: true },
        start_time: { type: 'number', description: 'Temps de début dans le rush (secondes)' },
        end_time: { type: 'number', description: 'Temps de fin dans le rush (secondes)' }
      },
      required: ['project_id']
    }
  },
  {
    name: 'save_edit_spec',
    description: 'Enregistrer le scénario technique (timeline, pistes MOTION, LAYOUT, SFX, MUSIC)',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'ID ou slug du projet' },
        edit_spec: { type: 'object', description: 'Spécification technique du montage (timeline et calques)' }
      },
      required: ['project_id', 'edit_spec']
    }
  },
  {
    name: 'write_motion_component',
    description: 'Créer ou mettre à jour un composant d\'animation HTML complet (<!doctype html>...) piloté par window.setT(t)',
    inputSchema: {
      type: 'object',
      properties: {
        component_name: { type: 'string', description: 'Nom du composant (ex: rocket_launch, chart_bar)' },
        code: { type: 'string', description: 'Document HTML complet (<!doctype html>...) incluant les éléments DOM et window.setT = function(t) { ... }' },
        description: { type: 'string', description: 'Ce que l\'animation représente' },
        has_alpha: { type: 'boolean', default: true },
        project_id: { type: 'string', description: 'Optionnel : ID ou slug du projet cible' }
      },
      required: ['component_name', 'code']
    }
  },
  {
    name: 'capture_motion_component',
    description: 'Transformer une animation de composant en séquence vidéo (540x960 ou 1080x1920, 12-30 fps, alpha)',
    inputSchema: {
      type: 'object',
      properties: {
        component_name: { type: 'string', description: 'Nom du composant créé via write_motion_component' },
        resolution: { type: 'string', enum: ['540x960', '1080x1920'], default: '1080x1920' },
        fps: { type: 'number', minimum: 12, maximum: 30, default: 30 },
        duration: { type: 'number', minimum: 0.5, maximum: 20.0, default: 5.0 },
        has_alpha: { type: 'boolean', default: true }
      },
      required: ['component_name']
    }
  },
  {
    name: 'render_short',
    description: 'Produire un rendu vidéo (draft rapide ou rendu final 1080x1920 MP4)',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'ID ou slug du projet' },
        quality: { type: 'string', enum: ['draft', 'final'], default: 'draft' },
        version: { type: 'string', description: 'Nom de version (ex: v2, v3)' },
        fps: { type: 'number', enum: [30, 60], default: 30 }
      },
      required: ['project_id']
    }
  },
  {
    name: 'job_status',
    description: 'Suivre l\'état d\'avancement d\'une tâche de rendu ou de transcription',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'ID du job retourné par render_short ou transcribe_short' }
      },
      required: ['job_id']
    }
  },
  {
    name: 'get_short_outputs',
    description: 'Récupérer les livrables d\'un projet : MP4 final, SRT/VTT, miniatures, planche contact',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'ID ou slug du projet' },
        version: { type: 'string', description: 'Version souhaitée (défaut: current)' }
      },
      required: ['project_id']
    }
  },
  {
    name: 'make_reference_contact_sheet',
    description: 'Extraire une planche de 12 images d’un rendu réel pour le contrôle qualité. Choisir draft ou final.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'ID ou slug du projet' },
        version: { type: 'string', default: 'current' },
        quality: { type: 'string', enum: ['draft', 'final'], default: 'draft' }
      },
      required: ['project_id']
    }
  },
  {
    name: 'save_style_profile',
    description: 'Enregistrer un profil graphique réutilisable (couleurs, typo, composition)',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Nom du style (ex: Melvyn Dark Orange)' },
        font_family: { type: 'string' },
        accent_color: { type: 'string' },
        text_color: { type: 'string' },
        card_bg: { type: 'string' },
        visual_beats_target: { type: 'number', default: 22 }
      },
      required: ['name', 'accent_color']
    }
  },
  {
    name: 'upload_source_video',
    description: 'Importer une vidéo directement dans takes/ (URL ou base64)',
    inputSchema: {
      type: 'object',
      properties: {
        filename: { type: 'string', description: 'Nom du fichier cible sous takes/' },
        video_url: { type: 'string', description: 'URL de la vidéo source ou pièce jointe' },
        video_data_base64: { type: 'string', description: 'Contenu binaire base64 optionnel' },
        duration: { type: 'number', description: 'Durée en secondes' }
      },
      required: ['filename']
    }
  },
  {
    name: 'list_projects',
    description: 'Lister tous les projets de Shorts créés dans le studio avec leurs statuts',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'get_project',
    description: 'Ouvrir un projet et obtenir sa configuration complète (mode, timeline, version, etc.)',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'ID ou slug du projet' }
      },
      required: ['project_id']
    }
  },
  {
    name: 'get_studio_url',
    description: 'Obtenir le lien direct partageable vers le projet dans l\'interface Video Agent Studio',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'ID ou slug du projet' }
      },
      required: ['project_id']
    }
  },
  {
    name: 'list_feedbacks',
    description: 'Lire les retours, commentaires et demandes de modifications horodatés pour un projet',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'ID ou slug du projet' },
        status: { type: 'string', enum: ['all', 'open', 'resolved'], default: 'all' }
      },
      required: ['project_id']
    }
  },
  {
    name: 'add_feedback',
    description: 'Ajouter un commentaire ou une demande de modification horodatée sur la vidéo',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'ID ou slug du projet' },
        text: { type: 'string', description: 'Description de la modification souhaitée' },
        timestamp: { type: 'number', description: 'Timecode en secondes' },
        timeFormatted: { type: 'string', description: 'Timecode formaté (ex: 00:07.43)' },
        targetElement: { type: 'string', description: 'Composant ou calque ciblé' },
        type: { type: 'string', enum: ['comment', 'cut', 'idea'], default: 'comment' }
      },
      required: ['project_id', 'text']
    }
  },
  {
    name: 'create_project_version',
    description: 'Créer une nouvelle itération du projet (v2, v3...) après application des retours',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'ID ou slug du projet' },
        version: { type: 'string', description: 'Nom de la nouvelle version (ex: v2, v3)' },
        notes: { type: 'string', description: 'Notes sur les changements apportés' },
        duration: { type: 'number', description: 'Nouvelle durée en secondes' }
      },
      required: ['project_id']
    }
  },
  {
    name: 'get_version_history',
    description: 'Consulter l\'historique complet des versions et rendus d\'un projet',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'ID ou slug du projet' }
      },
      required: ['project_id']
    }
  }
];

async function executeToolCall(toolName: string, args: any) {
  switch (toolName) {
    case 'studio_status': {
      const projects = getAllProjects();
      const takes = getAvailableTakes();
      const checkBinary = (binary: string) => {
        try {
          const result = spawnSync(binary, ['-version'], { encoding: 'utf-8', timeout: 5000 });
          return result.status === 0;
        } catch { return false; }
      };
      const modelPath = process.env.WHISPER_MODEL_PATH || '';
      const whisperModelPresent = Boolean(modelPath && fs.existsSync(modelPath));
      const pendingJobs = fs.existsSync(path.join(STORAGE_DIR, 'jobs'))
        ? fs.readdirSync(path.join(STORAGE_DIR, 'jobs')).filter(file => file.endsWith('.json')).length
        : 0;
      return {
        status: 'online',
        serverTime: new Date().toISOString(),
        runtime: {
          node: process.version,
          platform: process.platform,
          architecture: process.arch,
          environment: process.env.NODE_ENV || 'development'
        },
        engine: {
          ffmpeg: checkBinary('ffmpeg'),
          ffprobe: checkBinary('ffprobe'),
          chromium: (() => {
            try { return fs.existsSync(process.env.CHROME_PATH || chromium.executablePath()); } catch { return false; }
          })(),
          whisperCli: checkBinary(process.env.WHISPER_CLI_PATH || 'whisper-cli'),
          whisperModel: whisperModelPresent,
          modelPathConfigured: Boolean(modelPath),
          motionCapture: true
        },
        counts: {
          projects: projects.length,
          sourceVideos: takes.length,
          renderJobs: pendingJobs
        },
        storage: {
          root: STORAGE_DIR,
          takes: TAKES_DIR,
          renders: RENDERS_DIR,
          projects: PROJECTS_DIR,
          persistentMountConfigured: STORAGE_DIR !== path.resolve(__dirname, 'storage')
        },
        limitations: [
          'Audio mixing, music and SFX tracks require explicit assets and are not yet included in every render configuration.',
          'Cloud object persistence is only durable after a private Cloud Storage bucket is mounted and STORAGE_DIR points to it.',
          'Authentication must be configured with STUDIO_API_KEY in production.'
        ]
      };
    }

    case 'list_source_videos': {
      const takes = getAvailableTakes();
      return {
        count: takes.length,
        directory: 'storage/takes',
        videos: takes
      };
    }

    case 'download_source_video': {
      const vid = await downloadRemoteVideo(args.url, args.filename);
      return {
        success: true,
        message: `Vidéo "${vid.name}" téléchargée avec succès sur le disque dans storage/takes/ (${vid.sizeMb} Mo, ${vid.duration}s, ${vid.resolution}).`,
        video: vid
      };
    }

    case 'upload_source_video': {
      const filename = args.filename || `rush-${Date.now()}.mp4`;
      if (args.video_data_base64 || args.base64) {
        const video = saveUploadedVideo(filename, args.video_data_base64 || args.base64);
        return { success: true, video, message: `Vidéo réellement enregistrée et validée par FFprobe : ${video.name}.` };
      }
      if (args.video_url) {
        const video = await downloadRemoteVideo(args.video_url, filename);
        return { success: true, video, message: `Vidéo réellement téléchargée et validée par FFprobe : ${video.name}.` };
      }
      throw new Error('Import non effectué : fournissez video_data_base64 ou video_url. Aucun fichier fictif ne sera créé.');
    }

    case 'create_short_project': {
      const mode = args.mode || 'split_screen_clips';
      if (!['faceless_explainer', 'split_screen_clips'].includes(mode)) throw new Error('Mode de production invalide.');
      const slug = String(args.slug || `short-${Date.now()}`);
      if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(slug)) throw new Error('Slug invalide (minuscules, chiffres et tirets, 2 à 49 caractères).');
      if (getProject(slug)) throw new Error(`Un projet avec le slug "${slug}" existe déjà.`);
      const takes = getAvailableTakes();
      const source = args.source_video ? takes.find(video => video.name === args.source_video) : undefined;
      if (args.source_video && !source) throw new Error(`Vidéo source introuvable dans takes/: ${args.source_video}`);
      if (mode === 'split_screen_clips' && !source) {
        throw new Error('Le mode split-screen nécessite un rush réel présent dans takes/. Importez le fichier avant de créer le projet.');
      }

      const duration = Number(args.duration) || source?.duration || 45;
      if (!Number.isFinite(duration) || duration < 1 || duration > 180) throw new Error('Durée de projet invalide (1 à 180 secondes).');
      const fps = Number(args.fps) || 30;
      const now = new Date().toISOString();
      const newProj: ShortProject = {
        id: `proj-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
        slug,
        title: String(args.title || 'Nouveau Short').slice(0, 160),
        mode,
        platform: args.platform || 'instagram',
        status: 'draft',
        duration,
        fps,
        resolution: { width: 1080, height: 1920 },
        ...(source ? { sourceVideoName: source.name, speakerVideoUrl: source.url } : {}),
        currentVersion: 'v1',
        versions: [{
          version: 'v1',
          createdAt: now,
          status: 'draft',
          duration,
          fps,
          notes: 'Projet initialisé. Aucun rendu ni transcription n’a encore été produit.'
        }],
        transcript: [],
        motionTrack: [],
        layoutTrack: [{ id: 'layout-main', layout: mode === 'split_screen_clips' ? 'split' : 'fullscreen', start: 0, end: duration }],
        sfxTrack: [],
        musicTrack: { trackName: '', volume: 0.15, ducking: true },
        feedbacks: [],
        motionComponents: {},
        contactSheet: [],
        ...(typeof args.script === 'string' && args.script.trim() ? { editSpec: { script: args.script.trim().slice(0, 15000) } } : {}),
        styleProfile: {
          name: 'Default Editorial',
          fontFamily: 'Inter, sans-serif',
          accentColor: '#FF6B00',
          textColor: '#171717',
          cardBg: '#FFFFFF',
          captionsPosition: 'center_divider',
          visualBeatsTarget: 20
        }
      };
      saveProject(newProj);
      return {
        success: true,
        projectId: newProj.id,
        project: newProj,
        message: `Projet "${newProj.title}" créé en brouillon. La transcription et les rendus restent à produire.`
      };
    }

    case 'transcribe_short': {
      const proj = getProject(args.project_id);
      if (!proj) throw new Error(`Projet "${args.project_id}" introuvable.`);
      const sourceName = proj.preparedVideoName || proj.sourceVideoName;
      if (!sourceName) throw new Error('Aucune vidéo source n’est associée au projet.');
      const source = getAvailableTakes().find(video => video.name === sourceName);
      if (!source?.path) throw new Error(`Fichier source absent du stockage: ${sourceName}`);
      const words = await extractAudioAndTranscribe(proj, source.path, args.language || 'fr');
      if (!words.length) throw new Error('Whisper n’a retourné aucun mot horodaté.');
      proj.transcript = words;
      saveProject(proj);
      const jobId = `transcribe-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const now = new Date().toISOString();
      saveJob({
        id: jobId, projectId: proj.id, slug: proj.slug, version: proj.currentVersion,
        status: 'completed', progress: 100, outputMp4: '', thumbnailUrl: '', contactSheetUrl: '',
        duration: proj.duration, startedAt: now, completedAt: now,
        log: `Whisper exécuté sur ${sourceName}: ${words.length} mots horodatés.`
      });
      return {
        jobId, status: 'completed', wordsCount: words.length,
        language: args.language || 'fr', timingSource: 'whisper.cpp -ml 1',
        message: `Transcription réellement exécutée par whisper.cpp : ${words.length} mots horodatés.`
      };
    }

    case 'read_short_transcript': {
      const proj = getProject(args.project_id);
      if (!proj) throw new Error(`Projet "${args.project_id}" introuvable.`);
      return {
        projectId: proj.id,
        slug: proj.slug,
        wordsCount: proj.transcript.length,
        transcript: proj.transcript,
        fullText: proj.transcript.filter(w => !w.isCut).map(w => w.word).join(' ')
      };
    }

    case 'prepare_short': {
      const proj = getProject(args.project_id);
      if (!proj) throw new Error(`Projet "${args.project_id}" introuvable.`);
      if (!proj.sourceVideoName) throw new Error('Aucune vidéo source à préparer pour ce projet.');
      const original = getAvailableTakes().find(video => video.name === proj.sourceVideoName);
      if (!original?.path) throw new Error(`Vidéo source introuvable: ${proj.sourceVideoName}`);
      proj.status = 'preparing';
      const result = prepareShortMedia(proj, original.path);
      if (result.changed && result.outputName) proj.preparedVideoName = result.outputName;
      proj.duration = result.adjustedDuration;
      proj.status = 'draft';
      saveProject(proj);
      return {
        success: true,
        projectId: proj.id,
        sourceVideoName: original.name,
        preparedVideoName: result.outputName,
        changed: result.changed,
        silencesDetected: result.silences.length,
        silencesRemovedSeconds: result.totalSilencesRemoved,
        originalDuration: result.originalDuration,
        adjustedDuration: result.adjustedDuration,
        speechSegments: result.speechSegments.length,
        message: result.changed
          ? `Montage préparatoire FFmpeg réellement créé: ${result.outputName}; ${result.totalSilencesRemoved.toFixed(2)} s de silence supprimées.`
          : 'Analyse FFmpeg terminée : aucune coupe suffisamment longue à appliquer. Le rush original est conservé.'
      };
    }

    case 'save_edit_spec': {
      const proj = getProject(args.project_id);
      if (!proj) throw new Error(`Projet "${args.project_id}" introuvable.`);
      if (!args.edit_spec || typeof args.edit_spec !== 'object' || Array.isArray(args.edit_spec)) {
        throw new Error('edit_spec doit être un objet JSON.');
      }
      proj.editSpec = args.edit_spec;
      if (Array.isArray(args.edit_spec.motionTrack)) proj.motionTrack = args.edit_spec.motionTrack;
      if (Array.isArray(args.edit_spec.layoutTrack)) proj.layoutTrack = args.edit_spec.layoutTrack;
      if (Array.isArray(args.edit_spec.sfxTrack)) proj.sfxTrack = args.edit_spec.sfxTrack;
      saveProject(proj);
      return {
        success: true,
        projectId: proj.id,
        specPath: `storage/projects/${proj.id}/spec.json`,
        motionItems: proj.motionTrack.length,
        layoutItems: proj.layoutTrack.length,
        sfxItems: proj.sfxTrack.length,
        message: 'Spécification complète du montage enregistrée en JSON.'
      };
    }

    case 'write_motion_component': {
      const componentName = String(args.component_name || '');
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{1,40}$/.test(componentName)) throw new Error('Nom de composant invalide.');
      const rawCode = String(args.code || '');
      if (!rawCode.includes('window.setT')) throw new Error('Le composant doit exposer window.setT(t).');
      const hasHtmlTags = /<[a-z][\s\S]*>/i.test(rawCode);
      const html = /<html[\s>]|<!doctype/i.test(rawCode)
        ? rawCode
        : hasHtmlTags
          ? `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}*{box-sizing:border-box}</style></head><body>${rawCode}</body></html>`
          : `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent;display:flex;align-items:center;justify-content:center;font-family:Inter,sans-serif;color:#fff}*{box-sizing:border-box}</style></head><body><div id="app"></div><div id="c"></div><script>${rawCode}</script></body></html>`;
      const id = `comp-${componentName.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`;
      const comp: MotionComponent = {
        id, name: componentName, code: html,
        description: args.description || 'Composant d’animation personnalisé',
        tRange: [0, 1], width: 1080, height: 1920, fps: 30,
        hasAlpha: args.has_alpha ?? true
      };
      fs.mkdirSync(COMPONENTS_DIR, { recursive: true });
      fs.writeFileSync(path.join(COMPONENTS_DIR, `${componentName}.html`), html, 'utf-8');
      if (args.project_id) {
        const target = getProject(String(args.project_id));
        if (!target) throw new Error(`Projet "${args.project_id}" introuvable.`);
        target.motionComponents = target.motionComponents || {};
        target.motionComponents[id] = comp;
        saveProject(target);
      } else {
        const all = getAllProjects();
        all.filter(p => p.motionComponents?.[id] || (p.motionTrack || []).some(m => m.componentId === id)).forEach(project => {
          project.motionComponents[id] = comp;
          saveProject(project);
        });
      }
      return {
        success: true, componentId: id, name: comp.name,
        htmlPath: `storage/components/${componentName}.html`,
        message: `Composant HTML enregistré. La capture réelle doit encore être exécutée avec capture_motion_component.`
      };
    }

    case 'capture_motion_component': {
      const name = String(args.component_name || '');
      const duration = Number(args.duration) || 5;
      const fps = Number(args.fps) || 30;
      const resolution = args.resolution === '540x960' ? '540x960' : '1080x1920';
      const alpha = args.has_alpha !== false;
      const asset = await captureMotionComponentAsset(name, duration, fps, resolution, alpha);
      if (!fs.existsSync(asset.mp4Path) || asset.sizeBytes < 1024) {
        throw new Error('La capture a échoué : aucun clip vidéo valide n’a été produit.');
      }
      return {
        success: true,
        component: name,
        framesCount: asset.framesCount,
        videoAssetUrl: asset.mp4Url,
        previewUrl: asset.pngUrl,
        sizeBytes: asset.sizeBytes,
        message: `Capture Chromium réelle: ${asset.framesCount} images rendues via window.setT(t), puis encodées par FFmpeg.`
      };
    }

    case 'render_short': {
      const proj = getProject(args.project_id);
      if (!proj) throw new Error(`Projet "${args.project_id}" introuvable.`);
      const activeDraft = (proj.versions || []).find(version => version.version === proj.currentVersion && version.status === 'draft');
      const nextNum = (proj.versions || []).length + 1;
      const nextV = args.version || activeDraft?.version || `v${nextNum}`;
      if (!/^[a-z0-9][a-z0-9-]{0,20}$/.test(nextV)) throw new Error('Identifiant de version invalide.');
      const splitLayout = proj.mode === 'split_screen_clips' &&
        (proj.layoutTrack || []).some(item => item.layout === 'split');
      const quality = args.quality === 'final' ? 'final' : 'draft';
      const renderTag = quality === 'draft' ? `${nextV}_draft` : nextV;
      const jobId = `job-render-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const job: RenderJob = {
        id: jobId,
        projectId: proj.id,
        slug: proj.slug,
        version: nextV,
        status: 'processing',
        progress: 2,
        outputMp4: `/renders/${proj.slug}_${renderTag}.mp4`,
        thumbnailUrl: `/renders/${proj.slug}_${renderTag}_thumb.jpg`,
        contactSheetUrl: `/renders/${proj.slug}_${renderTag}_contact.jpg`,
        duration: Math.max(1, Math.min(Number(proj.duration) || 30, 180)),
        startedAt: new Date().toISOString(),
        log: 'Préparation des captures motion et du rendu FFmpeg...'
      };
      saveJob(job);
      const trackItems = proj.motionTrack || [];
      for (const item of trackItems) {
        if (!proj.motionComponents?.[item.componentId]) {
          throw new Error(`Composant manquant pour la piste de mouvement: ${item.componentId}`);
        }
      }
      void (async () => {
        try {
          for (let i = 0; i < trackItems.length; i++) {
            const item = trackItems[i];
            const component = proj.motionComponents[item.componentId];
            const dur = Math.max(0.5, Math.min(20, Number(item.end) - Number(item.start)));
            job.log = `Capture Chromium du composant ${component.name} (${i + 1}/${trackItems.length})...`;
            job.progress = Math.min(25, 3 + Math.round(((i + 1) / Math.max(1, trackItems.length)) * 20));
            saveJob(job);
            await captureMotionComponentAsset(
              component.name,
              dur,
              Math.min(30, component.fps || 30),
              splitLayout ? '1080x960' : '1080x1920',
              Boolean(component.hasAlpha)
            );
          }
          startRenderShort(proj, nextV, { quality: args.quality, fps: args.fps, existingJob: job });
        } catch (err: any) {
          job.status = 'failed';
          job.error = err?.message || 'Erreur pendant la capture ou le rendu.';
          job.completedAt = new Date().toISOString();
          saveJob(job);
        }
      })();

      return {
        success: true,
        jobId: job.id,
        projectId: proj.id,
        version: nextV,
        status: job.status,
        progress: job.progress,
        outputMp4: job.outputMp4,
        thumbnailUrl: job.thumbnailUrl,
        contactSheetUrl: job.contactSheetUrl,
        resolution: '1080x1920',
        message: `Rendu vidéo FFmpeg MP4 lancé pour la version ${nextV} (Job ID: ${job.id}). Suivi en temps réel via job_status.`
      };
    }

    case 'job_status': {
      const job = getJob(args.job_id);
      if (!job) throw new Error(`Tâche inconnue: ${args.job_id}`);
      return job;
    }

    case 'get_short_outputs': {
      const proj = getProject(args.project_id);
      if (!proj) throw new Error(`Projet "${args.project_id}" introuvable.`);
      const version = String(args.version || proj.currentVersion);
      if (!/^[a-z0-9][a-z0-9-]{0,20}$/.test(version)) throw new Error('Identifiant de version invalide.');
      const finalName = `${proj.slug}_${version}.mp4`;
      const draftName = `${proj.slug}_${version}_draft.mp4`;
      const finalPath = path.join(RENDERS_DIR, finalName);
      const draftPath = path.join(RENDERS_DIR, draftName);
      const exists = fs.existsSync(finalPath) && fs.statSync(finalPath).size >= 1024;
      const draftExists = fs.existsSync(draftPath) && fs.statSync(draftPath).size >= 1024;
      if (!exists && !draftExists) {
        throw new Error(`Aucun MP4 réel trouvé pour ${version}. Lancez d’abord render_short.`);
      }
      const selectedPath = exists ? finalPath : draftPath;
      const metadata = probeVideo(selectedPath);
      const thumbName = exists ? `${proj.slug}_${version}_thumb.jpg` : `${proj.slug}_${version}_draft_thumb.jpg`;
      const contactName = exists ? `${proj.slug}_${version}_contact.jpg` : `${proj.slug}_${version}_draft_contact.jpg`;
      const thumbExists = fs.existsSync(path.join(RENDERS_DIR, thumbName));
      const contactExists = fs.existsSync(path.join(RENDERS_DIR, contactName));
      return {
        projectId: proj.id,
        slug: proj.slug,
        version,
        status: exists ? 'final' : 'draft-only',
        files: {
          mp4: exists ? `/renders/${finalName}` : null,
          draftMp4: draftExists ? `/renders/${draftName}` : null,
          thumbnail: thumbExists ? `/renders/${thumbName}` : null,
          contactSheet: contactExists ? `/renders/${contactName}` : null,
          contactSheetSignedUrl: contactExists ? `/renders/${contactName}?media_token=${issueMediaToken(`/renders/${contactName}`)}` : null,
          subtitlesSrt: fs.existsSync(path.join(PROJECTS_DIR, proj.id, 'subtitles.srt')) ? `/storage/projects/${proj.id}/subtitles.srt` : null
        },
        metadata: {
          existsOnDisk: true,
          sizeMb: Number((fs.statSync(selectedPath).size / (1024 * 1024)).toFixed(2)),
          duration: metadata.duration,
          resolution: metadata.resolution,
          fps: metadata.fps,
          codec: metadata.codec,
          hasAudio: metadata.hasAudio
        }
      };
    }

    case 'make_reference_contact_sheet': {
      const proj = getProject(args.project_id);
      if (!proj) throw new Error(`Projet "${args.project_id}" introuvable.`);
      const version = args.version && args.version !== 'current' ? String(args.version) : proj.currentVersion;
      if (!/^v[0-9]{1,3}$/.test(version)) throw new Error('Identifiant de version invalide.');
      const quality = args.quality === 'final' ? 'final' : 'draft';
      const renderTag = quality === 'draft' ? `${version}_draft` : version;
      const mp4Path = path.join(RENDERS_DIR, `${proj.slug}_${renderTag}.mp4`);
      if (!fs.existsSync(mp4Path) || fs.statSync(mp4Path).size < 1024) {
        throw new Error(`Le MP4 ${renderTag} n’existe pas. Impossible de créer une planche de contact.`);
      }
      const outputPath = path.join(RENDERS_DIR, `${proj.slug}_${renderTag}_contact.jpg`);
      const ok = generateContactSheet(mp4Path, outputPath, probeVideo(mp4Path).duration);
      if (!ok || !fs.existsSync(outputPath) || fs.statSync(outputPath).size < 1024) {
        throw new Error('FFmpeg n’a pas produit de planche de contact exploitable.');
      }
      return {
        success: true,
        projectId: proj.id,
        version,
        quality,
        contactSheetUrl: `/renders/${path.basename(outputPath)}`,
        contactSheetSignedUrl: `/renders/${path.basename(outputPath)}?media_token=${issueMediaToken(`/renders/${path.basename(outputPath)}`)}`,
        outputBytes: fs.statSync(outputPath).size,
        qcPassed: false,
        message: `Planche de contact réelle du rendu ${quality}. Inspection visuelle requise; la création de la planche ne valide pas le QC.`
      };
    }

    case 'save_style_profile': {
      if (!fs.existsSync(STYLES_DIR)) fs.mkdirSync(STYLES_DIR, { recursive: true });
      fs.writeFileSync(path.join(STYLES_DIR, `${args.name}.json`), JSON.stringify(args, null, 2), 'utf-8');
      return {
        success: true,
        style: args,
        message: `Profil de style "${args.name}" enregistré sur disque.`
      };
    }

    case 'list_projects': {
      const all = getAllProjects();
      return {
        projects: all.map(p => ({
          id: p.id,
          slug: p.slug,
          title: p.title,
          currentVersion: p.currentVersion,
          mode: p.mode,
          platform: p.platform,
          duration: p.duration,
          feedbacksCount: (p.feedbacks || []).length,
          openFeedbacksCount: (p.feedbacks || []).filter(f => !f.resolved).length,
          versionsCount: (p.versions || []).length,
          studioUrl: process.env.PUBLIC_APP_URL
            ? `${process.env.PUBLIC_APP_URL.replace(/\/$/, '')}/?project=${encodeURIComponent(p.id)}`
            : null
        }))
      };
    }

    case 'get_project': {
      const proj = getProject(args.project_id);
      if (!proj) throw new Error(`Projet "${args.project_id}" introuvable.`);
      return {
        project: proj,
        studioUrl: getPublicBaseUrl() ? `${getPublicBaseUrl()}/?project=${encodeURIComponent(proj.id)}` : `/?project=${encodeURIComponent(proj.id)}`
      };
    }

    case 'get_studio_url': {
      const proj = getProject(args.project_id);
      if (!proj) throw new Error(`Projet "${args.project_id}" introuvable.`);
      const baseUrl = (process.env.PUBLIC_APP_URL || process.env.APP_URL || '').replace(/\/$/, '');
      const projectPath = `/?project=${encodeURIComponent(proj.id)}`;
      const cloudUrl = baseUrl ? `${baseUrl}${projectPath}` : null;
      return {
        projectId: proj.id,
        slug: proj.slug,
        title: proj.title,
        currentVersion: proj.currentVersion,
        cloudUrl,
        relativeUrl: projectPath,
        needsPublicBaseUrl: !baseUrl,
        shareableMessage: cloudUrl
          ? `Lien d'inspection directe dans Video Agent Studio : ${cloudUrl}`
          : 'PUBLIC_APP_URL doit être configurée dans Cloud Run avant de générer un lien public fiable.'
      };
    }

    case 'list_feedbacks': {
      const proj = getProject(args.project_id);
      if (!proj) throw new Error(`Projet "${args.project_id}" introuvable.`);
      const allFeedbacks = proj.feedbacks || [];
      const filter = args.status || 'all';
      const filtered = allFeedbacks.filter(f => {
        if (filter === 'open') return !f.resolved;
        if (filter === 'resolved') return f.resolved;
        return true;
      });
      return {
        projectId: proj.id,
        version: proj.currentVersion,
        total: allFeedbacks.length,
        openCount: allFeedbacks.filter(f => !f.resolved).length,
        feedbacks: filtered
      };
    }

    case 'add_feedback': {
      const proj = getProject(args.project_id);
      if (!proj) throw new Error(`Projet "${args.project_id}" introuvable.`);
      const time = Number(args.timestamp) || 0;
      const formatted = args.timeFormatted || `00:${time < 10 ? '0' : ''}${time.toFixed(2)}`;
      const newFb: FeedbackItem = {
        id: `fb-${Date.now()}`,
        timestamp: time,
        timeFormatted: formatted,
        text: args.text,
        author: args.author || 'Gabriel',
        resolved: false,
        targetElement: args.targetElement,
        drawingSnapshot: args.drawingSnapshot,
        createdAt: 'À l\'instant'
      };
      if (!proj.feedbacks) proj.feedbacks = [];
      proj.feedbacks.unshift(newFb);
      saveProject(proj);
      return {
        success: true,
        feedback: newFb,
        message: `Retour enregistré sur disque au timecode [${formatted}] : "${args.text}"`
      };
    }

    case 'create_project_version': {
      const proj = getProject(args.project_id);
      if (!proj) throw new Error(`Projet "${args.project_id}" introuvable.`);
      const nextNum = (proj.versions || []).length + 1;
      const versionStr = String(args.version || `v${nextNum}`);
      if (!/^v[0-9]{1,3}$/.test(versionStr)) throw new Error('Le nom de version doit être v1, v2, v3…');
      if ((proj.versions || []).some(item => item.version === versionStr)) {
        throw new Error(`La version "${versionStr}" existe déjà. Aucun fichier ne sera écrasé.`);
      }
      const newVersion = {
        version: versionStr,
        createdAt: new Date().toISOString(),
        status: 'draft' as const,
        duration: Number(args.duration) || proj.duration,
        fps: Number(args.fps) || proj.fps,
        notes: String(args.notes || `Brouillon ${versionStr}; en attente de rendu et de QC.`)
      };
      proj.versions.unshift(newVersion);
      proj.currentVersion = versionStr;
      proj.status = 'draft';
      saveProject(proj);
      return {
        success: true,
        projectId: proj.id,
        currentVersion: versionStr,
        versions: proj.versions,
        message: `Version brouillon "${versionStr}" créée sans modifier les fichiers des versions précédentes. Lancez render_short pour produire le MP4.`
      };
    }

    case 'get_version_history': {
      const proj = getProject(args.project_id);
      if (!proj) throw new Error(`Projet "${args.project_id}" introuvable.`);
      return {
        projectId: proj.id,
        slug: proj.slug,
        currentVersion: proj.currentVersion,
        versions: proj.versions
      };
    }

    default:
      throw new Error(`Outil inconnu : ${toolName}`);
  }
}

async function handleMcpJsonRpc(body: any) {
  const { id, method, params } = body || {};
  if (method === 'initialize') {
    return {
      status: 200,
      payload: {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: {
            tools: { listChanged: true },
            resources: { subscribe: false, listChanged: false }
          },
          serverInfo: { name: 'video-agent-studio-vf', version: '2.0.0' }
        }
      }
    };
  }
  if (method === 'notifications/initialized') {
    return { status: 200, payload: null };
  }
  if (method === 'tools/list') {
    return {
      status: 200,
      payload: { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } }
    };
  }
  if (method === 'tools/call') {
    const { name, arguments: args } = params || {};
    try {
      const output = await executeToolCall(name, args || {});
      return {
        status: 200,
        payload: {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] }
        }
      };
    } catch (err: any) {
      return {
        status: 200,
        payload: {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `ERREUR : ${err.message}` }], isError: true }
        }
      };
    }
  }
  if (method === 'ping') {
    return { status: 200, payload: { jsonrpc: '2.0', id, result: {} } };
  }
  return {
    status: 200,
    payload: {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Méthode non implémentée: ${method}` }
    }
  };
}

const mcpSseSessions = new Map<string, Response>();

app.post(['/api/mcp', '/mcp'], async (req: Request, res: Response) => {
  const { status, payload } = await handleMcpJsonRpc(req.body);
  if (payload === null) return res.status(status).send();
  return res.status(status).json(payload);
});

app.get(['/api/mcp/sse', '/mcp/sse', '/sse'], (req: Request, res: Response) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive'
  });
  const sessionId = `mcp-${Date.now()}-${randomBytes(6).toString('hex')}`;
  mcpSseSessions.set(sessionId, res);
  res.write(`event: endpoint\ndata: /api/mcp/messages?sessionId=${sessionId}\n\n`);
  const keepalive = setInterval(() => {
    if (!res.writableEnded) res.write(`: keepalive\n\n`);
  }, 25_000);
  req.on('close', () => {
    clearInterval(keepalive);
    mcpSseSessions.delete(sessionId);
  });
});

app.post(['/api/mcp/messages', '/mcp/messages', '/messages'], async (req: Request, res: Response) => {
  const sessionId = String(req.query.sessionId || '');
  const { payload } = await handleMcpJsonRpc(req.body);
  if (payload !== null && sessionId && mcpSseSessions.has(sessionId)) {
    const sseRes = mcpSseSessions.get(sessionId)!;
    if (!sseRes.writableEnded) {
      sseRes.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
    }
  }
  return res.status(202).json(payload ?? { status: 'accepted' });
});

app.get(['/api/openapi.json', '/openapi.json', '/.well-known/openapi.json'], (req: Request, res: Response) => {
  const host = req.get('host') || 'localhost:3000';
  const protocol = req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
  const serverUrl = `${protocol}://${host}`;

  const openApiSpec = {
    openapi: '3.1.0',
    info: {
      title: 'Video Agent Studio VF — API pour ChatGPT',
      description: 'API et commandes du studio de production vidéo assisté par IA (moteur WebCodecs & Playwright, Whisper, montage, timeline, animations window.setT, et contrôle qualité).',
      version: '2.0.0'
    },
    servers: [
      {
        url: getPublicBaseUrl() || serverUrl,
        description: 'Serveur Actuel'
      }
    ],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Clé locale .studio-api-key (Bearer Token)'
        }
      }
    },
    security: [{ bearerAuth: [] }],
    paths: {
      '/api/studio/status': {
        get: {
          operationId: 'studio_status',
          summary: 'Vérifier l\'état du studio',
          description: 'Vérifie l\'état du moteur de rendu, de Whisper, du stockage et des tâches en cours.',
          responses: {
            '200': {
              description: 'Statut du studio',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/videos': {
        get: {
          operationId: 'list_source_videos',
          summary: 'Lister les vidéos sources',
          description: 'Liste les vidéos disponibles dans le dossier takes/ pour le montage.',
          responses: {
            '200': {
              description: 'Liste des vidéos',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/projects': {
        get: {
          operationId: 'list_projects',
          summary: 'Lister tous les projets de Shorts',
          responses: {
            '200': {
              description: 'Liste des projets',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        },
        post: {
          operationId: 'create_short_project',
          summary: 'Créer un nouveau projet Short',
          description: 'Crée un projet Mode A (Faceless Explainer) ou Mode B (Split-Screen Clip).',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['slug', 'title', 'mode'],
                  properties: {
                    slug: { type: 'string', description: 'Identifiant slug du projet' },
                    title: { type: 'string', description: 'Titre du Short' },
                    mode: { type: 'string', enum: ['faceless_explainer', 'split_screen_clips'] },
                    platform: { type: 'string', enum: ['instagram', 'tiktok', 'youtube_shorts'] },
                    source_video: { type: 'string', description: 'Vidéo source pour Mode B' }
                  }
                }
              }
            }
          },
          responses: {
            '200': {
              description: 'Projet créé',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/projects/{id}': {
        get: {
          operationId: 'get_project',
          summary: 'Obtenir les détails complets d\'un projet',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          responses: {
            '200': {
              description: 'Données détaillées du projet',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/projects/{id}/url': {
        get: {
          operationId: 'get_studio_url',
          summary: 'Obtenir l\'URL de consultation du projet dans le studio',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          responses: {
            '200': {
              description: 'URL du studio',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/projects/{id}/versions': {
        get: {
          operationId: 'get_version_history',
          summary: 'Consulter l\'historique des versions d\'un projet',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          responses: {
            '200': {
              description: 'Historique des versions',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        },
        post: {
          operationId: 'create_project_version',
          summary: 'Créer une nouvelle itération du projet (v2, v3...)',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    version: { type: 'string' },
                    notes: { type: 'string' },
                    duration: { type: 'number' }
                  }
                }
              }
            }
          },
          responses: {
            '200': {
              description: 'Nouvelle version créée',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/projects/{id}/transcribe': {
        post: {
          operationId: 'transcribe_short',
          summary: 'Transcrire avec Whisper mot-à-mot',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    language: { type: 'string', enum: ['fr', 'en', 'es', 'de', 'it', 'pt'], default: 'fr' }
                  }
                }
              }
            }
          },
          responses: {
            '200': {
              description: 'Transcription terminée',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/projects/{id}/transcript': {
        get: {
          operationId: 'read_short_transcript',
          summary: 'Lire la transcription complète avec timecodes',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          responses: {
            '200': {
              description: 'Transcription avec mots et timestamps',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/projects/{id}/prepare': {
        post: {
          operationId: 'prepare_short',
          summary: 'Préparer la timeline et l\'audio',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    cut_silences: { type: 'boolean', default: true }
                  }
                }
              }
            }
          },
          responses: {
            '200': {
              description: 'Timeline préparée',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/projects/{id}/spec': {
        post: {
          operationId: 'save_edit_spec',
          summary: 'Enregistrer le scénario technique de montage',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    edit_spec: { type: 'object' }
                  }
                }
              }
            }
          },
          responses: {
            '200': {
              description: 'Scénario technique sauvegardé',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/components': {
        post: {
          operationId: 'write_motion_component',
          summary: 'Créer une animation HTML/SVG/Canvas pilotée par window.setT(t)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['component_name', 'code'],
                  properties: {
                    component_name: { type: 'string' },
                    code: { type: 'string' },
                    description: { type: 'string' },
                    has_alpha: { type: 'boolean', default: true }
                  }
                }
              }
            }
          },
          responses: {
            '200': {
              description: 'Composant créé',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/projects/{id}/render': {
        post: {
          operationId: 'render_short',
          summary: 'Produire un rendu vidéo MP4 (draft ou final)',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    quality: { type: 'string', enum: ['draft', 'final'], default: 'draft' },
                    fps: { type: 'number', enum: [30, 60], default: 30 }
                  }
                }
              }
            }
          },
          responses: {
            '200': {
              description: 'Rendu produit',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/projects/{id}/outputs': {
        get: {
          operationId: 'get_short_outputs',
          summary: 'Récupérer les résultats et fichiers de sortie',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          responses: {
            '200': {
              description: 'Livrables disponibles',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/projects/{id}/contact-sheet': {
        post: {
          operationId: 'make_reference_contact_sheet',
          summary: 'Extraire une planche de 12 images pour le contrôle qualité',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          responses: {
            '200': {
              description: 'Planche de 12 images avec statuts QC',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/projects/{id}/feedbacks': {
        get: {
          operationId: 'list_feedbacks',
          summary: 'Lister les retours et commentaires d\'un projet',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          responses: {
            '200': {
              description: 'Liste des retours',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        },
        post: {
          operationId: 'add_feedback',
          summary: 'Ajouter un retour horodaté sur la vidéo',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['text'],
                  properties: {
                    timestamp: { type: 'number' },
                    timeFormatted: { type: 'string' },
                    text: { type: 'string' },
                    targetElement: { type: 'string' }
                  }
                }
              }
            }
          },
          responses: {
            '200': {
              description: 'Feedback ajouté',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/videos/download': {
        post: {
          operationId: 'download_source_video',
          summary: 'Télécharger ou importer une vidéo source',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['url'],
                  properties: {
                    url: { type: 'string' },
                    filename: { type: 'string' }
                  }
                }
              }
            }
          },
          responses: {
            '200': {
              description: 'Vidéo importée',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/videos/import': {
        post: {
          operationId: 'upload_source_video',
          summary: 'Importer une vidéo source directement dans takes/',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    filename: { type: 'string' },
                    video_url: { type: 'string' },
                    duration: { type: 'number' },
                    resolution: { type: 'string' },
                    sizeMb: { type: 'number' }
                  }
                }
              }
            }
          },
          responses: {
            '200': {
              description: 'Vidéo importée dans takes/',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/components/{name}/capture': {
        post: {
          operationId: 'capture_motion_component',
          summary: 'Capturer un composant motion en vidéo WebCodecs',
          parameters: [
            { name: 'name', in: 'path', required: true, schema: { type: 'string' } }
          ],
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    duration: { type: 'number', default: 3 }
                  }
                }
              }
            }
          },
          responses: {
            '200': {
              description: 'Capture terminée',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/jobs/{id}': {
        get: {
          operationId: 'job_status',
          summary: 'Vérifier l\'avancement d\'une tâche de rendu en arrière-plan',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          responses: {
            '200': {
              description: 'Statut de la tâche',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      },
      '/api/studio/styles': {
        post: {
          operationId: 'save_style_profile',
          summary: 'Enregistrer une charte graphique (couleurs, polices, DA)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name'],
                  properties: {
                    name: { type: 'string' },
                    accent_color: { type: 'string' },
                    font_family: { type: 'string' },
                    text_color: { type: 'string' },
                    card_bg: { type: 'string' }
                  }
                }
              }
            }
          },
          responses: {
            '200': {
              description: 'Style enregistré',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          }
        }
      }
    }
  };

  return res.json(openApiSpec);
});

app.get('/api/studio/status', asyncHandler(async (_req, res) => res.json(await executeToolCall('studio_status', {}))));
app.get('/api/studio/videos', asyncHandler(async (_req, res) => res.json(await executeToolCall('list_source_videos', {}))));
app.post('/api/studio/videos/download', asyncHandler(async (req, res) => res.json(await executeToolCall('download_source_video', req.body))));



app.get('/api/studio/projects', (req: Request, res: Response) => {
  return res.json({
    projects: getAllProjects()
  });
});

app.get('/api/studio/projects/:id', async (req: Request, res: Response) => {
  try {
    const result = await executeToolCall('get_project', { project_id: req.params.id });
    return res.json(result);
  } catch (err: any) {
    return res.status(404).json({ error: err.message });
  }
});

app.get('/api/studio/projects/:id/url', async (req: Request, res: Response) => {
  try {
    const result = await executeToolCall('get_studio_url', { project_id: req.params.id });
    return res.json(result);
  } catch (err: any) {
    return res.status(404).json({ error: err.message });
  }
});

app.get('/api/studio/projects/:id/versions', async (req: Request, res: Response) => {
  try {
    const result = await executeToolCall('get_version_history', { project_id: req.params.id });
    return res.json(result);
  } catch (err: any) {
    return res.status(404).json({ error: err.message });
  }
});

app.post('/api/studio/projects/:id/versions', async (req: Request, res: Response) => {
  try {
    const result = await executeToolCall('create_project_version', { project_id: req.params.id, ...req.body });
    return res.json(result);
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

app.post('/api/studio/projects', async (req: Request, res: Response) => {
  try {
    const result = await executeToolCall('create_short_project', req.body);
    return res.status(201).json(result);
  } catch (error: any) {
    return res.status(400).json({ error: error.message || 'Création du projet impossible.' });
  }
});

app.put('/api/studio/projects/:id', (req: Request, res: Response) => {
  const proj = getProject(req.params.id);
  if (!proj) return res.status(404).json({ error: 'Projet introuvable' });

  if (req.body.title) proj.title = req.body.title;
  if (req.body.speakerVideoUrl) proj.speakerVideoUrl = req.body.speakerVideoUrl;
  if (req.body.sourceVideoName) proj.sourceVideoName = req.body.sourceVideoName;
  if (req.body.platform) proj.platform = req.body.platform;
  if (req.body.mode) proj.mode = req.body.mode;
  if (req.body.transcript) proj.transcript = req.body.transcript;
  if (req.body.duration) proj.duration = Number(req.body.duration);

  saveProject(proj);
  return res.json({ success: true, project: proj });
});

app.delete('/api/studio/projects/:id', (req: Request, res: Response) => {
  const success = deleteProject(req.params.id);
  if (!success) return res.status(404).json({ error: 'Projet introuvable' });
  return res.json({ success: true, message: 'Projet supprimé du disque' });
});

app.post('/api/studio/videos/upload',
  express.raw({ type: ['video/mp4', 'video/quicktime', 'video/webm', 'application/octet-stream'], limit: '250mb' }),
  async (req: Request, res: Response) => {
    try {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return res.status(400).json({ error: 'Corps vidéo vide ou Content-Type non pris en charge.' });
      }
      const rawName = req.header('x-file-name') || 'upload.mp4';
      let filename = rawName;
      try { filename = decodeURIComponent(rawName); } catch { /* validated by saveUploadedVideo */ }
      const video = saveUploadedVideo(filename, req.body);
      return res.status(201).json({ success: true, video });
    } catch (error: any) {
      return res.status(400).json({ error: error.message || 'Import vidéo échoué.' });
    }
  }
);

app.post(['/api/studio/videos', '/api/studio/videos/import'], async (req: Request, res: Response) => {
  try {
    return res.json(await executeToolCall('upload_source_video', req.body));
  } catch (error: any) {
    return res.status(400).json({ error: error.message || 'Import vidéo échoué.' });
  }
});

app.post('/api/studio/projects/:id/transcribe', asyncHandler(async (req, res) => {
  return res.json(await executeToolCall('transcribe_short', { project_id: req.params.id, ...req.body }));
}));
app.get('/api/studio/projects/:id/transcript', asyncHandler(async (req, res) => {
  return res.json(await executeToolCall('read_short_transcript', { project_id: req.params.id }));
}));
app.post('/api/studio/projects/:id/prepare', asyncHandler(async (req, res) => {
  return res.json(await executeToolCall('prepare_short', { project_id: req.params.id, ...req.body }));
}));
app.post('/api/studio/projects/:id/spec', asyncHandler(async (req, res) => {
  return res.json(await executeToolCall('save_edit_spec', { project_id: req.params.id, edit_spec: req.body }));
}));
app.get('/api/studio/components', (_req, res) => {
  const components: Record<string, MotionComponent> = { ...initialMotionComponents };
  if (fs.existsSync(COMPONENTS_DIR)) {
    for (const file of fs.readdirSync(COMPONENTS_DIR)) {
      if (!file.endsWith('.html')) continue;
      const name = file.slice(0, -5);
      const id = `comp-${name.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`;
      const code = fs.readFileSync(path.join(COMPONENTS_DIR, file), 'utf-8');
      components[id] = {
        id,
        name,
        code,
        description: components[id]?.description || 'Composant HTML sauvegardé sur disque',
        tRange: [0, 1],
        width: 1080,
        height: 1920,
        fps: 30,
        hasAlpha: true
      };
    }
  }
  return res.json({ components });
});
app.post('/api/studio/components', asyncHandler(async (req, res) => {
  return res.json(await executeToolCall('write_motion_component', req.body));
}));
app.post('/api/studio/components/:id/capture', asyncHandler(async (req, res) => {
  return res.json(await executeToolCall('capture_motion_component', { component_name: req.params.id, ...req.body }));
}));
app.post('/api/studio/projects/:id/render', asyncHandler(async (req, res) => {
  return res.json(await executeToolCall('render_short', { project_id: req.params.id, ...req.body }));
}));
app.get('/api/studio/jobs/:id', asyncHandler(async (req, res) => {
  return res.json(await executeToolCall('job_status', { job_id: req.params.id }));
}));
app.get('/api/studio/projects/:id/outputs', asyncHandler(async (req, res) => {
  return res.json(await executeToolCall('get_short_outputs', { project_id: req.params.id, version: req.query.version as string }));
}));
app.post('/api/studio/projects/:id/contact-sheet', asyncHandler(async (req, res) => {
  return res.json(await executeToolCall('make_reference_contact_sheet', { project_id: req.params.id }));
}));
app.post('/api/studio/styles', asyncHandler(async (req, res) => {
  return res.json(await executeToolCall('save_style_profile', req.body));
}));

app.get('/api/studio/projects/:id/feedbacks', (req: Request, res: Response) => {
  const proj = getProject(req.params.id);
  if (!proj) return res.status(404).json({ error: 'Projet introuvable' });
  return res.json({ feedbacks: proj.feedbacks });
});

app.post('/api/studio/projects/:id/feedbacks', (req: Request, res: Response) => {
  const proj = getProject(req.params.id);
  if (!proj) return res.status(404).json({ error: 'Projet introuvable' });

  const { timestamp, timeFormatted, quoteText, text, targetElement, drawingSnapshot, type } = req.body;
  if (typeof text !== 'string' || !text.trim() || text.length > 3000) {
    return res.status(400).json({ error: 'Le commentaire doit contenir entre 1 et 3000 caractères.' });
  }
  const normalizedType = ['comment', 'cut', 'idea'].includes(type) ? type : 'comment';
  const safeTimestamp = Number(timestamp);
  const newFeedback: FeedbackItem = {
    id: `fb-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
    timestamp: Number.isFinite(safeTimestamp) && safeTimestamp >= 0 ? safeTimestamp : 0,
    timeFormatted: typeof timeFormatted === 'string' ? timeFormatted.slice(0, 20) : '00:00.00',
    quoteText: typeof quoteText === 'string' ? quoteText.slice(0, 500) : undefined,
    text: text.trim(),
    author: 'Utilisateur',
    resolved: false,
    targetElement: typeof targetElement === 'string' ? targetElement.slice(0, 300) : undefined,
    drawingSnapshot: typeof drawingSnapshot === 'string' && drawingSnapshot.length <= 2_000_000 ? drawingSnapshot : undefined,
    createdAt: new Date().toISOString(),
    type: normalizedType
  };

  if (!proj.feedbacks) proj.feedbacks = [];
  proj.feedbacks.unshift(newFeedback);
  saveProject(proj);
  return res.json({ success: true, feedback: newFeedback });
});

app.patch('/api/studio/projects/:id/feedbacks/:fId', (req: Request, res: Response) => {
  const proj = getProject(req.params.id);
  if (!proj) return res.status(404).json({ error: 'Projet introuvable' });

  const fb = proj.feedbacks.find(f => f.id === req.params.fId);
  if (!fb) return res.status(404).json({ error: 'Feedback introuvable' });

  if (typeof req.body.resolved === 'boolean') {
    fb.resolved = req.body.resolved;
  }
  if (req.body.text) {
    fb.text = req.body.text;
  }

  saveProject(proj);
  return res.json({ success: true, feedback: fb });
});

app.delete('/api/studio/projects/:id/feedbacks/:fId', (req: Request, res: Response) => {
  const proj = getProject(req.params.id);
  if (!proj) return res.status(404).json({ error: 'Projet introuvable' });

  proj.feedbacks = proj.feedbacks.filter(f => f.id !== req.params.fId);
  saveProject(proj);
  return res.json({ success: true, message: 'Feedback supprimé' });
});

app.patch('/api/studio/projects/:id/words/:wId/cut', (req: Request, res: Response) => {
  const proj = getProject(req.params.id);
  if (!proj) return res.status(404).json({ error: 'Projet introuvable' });

  const word = proj.transcript.find(w => w.id === req.params.wId);
  if (!word) return res.status(404).json({ error: 'Mot introuvable' });

  word.isCut = !word.isCut;
  saveProject(proj);
  return res.json({ success: true, word });
});

app.get('/api/studio/projects/:id/copy-prompt', (req: Request, res: Response) => {
  const proj = getProject(req.params.id);
  if (!proj) return res.status(404).json({ error: 'Projet introuvable' });

  const openFeedbacks = (proj.feedbacks || []).filter(f => !f.resolved);
  const promptLines = [
    `# RETOURS STUDIO VIDEO AGENT — Projet: ${proj.slug} (Version ${proj.currentVersion})`,
    `Format: ${proj.mode === 'split_screen_clips' ? 'Mode B — Split-Screen Clips' : 'Mode A — Faceless Explainer'} | 1080x1920 (9:16) | Durée: ${proj.duration}s`,
    '',
    'Voici les retours précis horodatés de la session d\'inspection vidéo :',
    ''
  ];

  if (openFeedbacks.length === 0) {
    promptLines.push('Aucun retour ouvert. La vidéo est validée (PASS QC). Prête pour rendu final.');
  } else {
    openFeedbacks.forEach((fb, idx) => {
      promptLines.push(`### Retour #${idx + 1} — Timecode [${fb.timeFormatted}]`);
      if (fb.targetElement) {
        promptLines.push(`- **Composant ciblé** : \`${fb.targetElement}\``);
      }
      promptLines.push(`- **Instruction** : ${fb.text}`);
      if (fb.drawingSnapshot) {
        promptLines.push(`- **Annotation graphique** : [Capture d'écran annotée attachée]`);
      }
      promptLines.push('');
    });

    promptLines.push('---');
    promptLines.push('## Instructions de correction pour l\'IA :');
    promptLines.push('1. Modifie le fichier `spec.json` ou les composants `motionComponents` correspondants.');
    promptLines.push('2. Respecte les règles de qualité : changement visuel toutes les 1.5s, 18-24 temps visuels, sous-titres de 2 à 5 mots max.');
    promptLines.push(`3. Après mise à jour, lance \`render_short\` pour générer la version suivante (v${proj.versions.length + 1}).`);
  }

  const promptMarkdown = promptLines.join('\n');
  return res.json({
    projectId: proj.id,
    slug: proj.slug,
    version: proj.currentVersion,
    openFeedbacksCount: openFeedbacks.length,
    promptMarkdown
  });
});

app.post('/api/studio/execute-tool', async (req: Request, res: Response) => {
  const { toolName, args } = req.body;
  try {
    const result = await executeToolCall(toolName, args || {});
    return res.json({ success: true, result });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Video Agent Studio VF server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
