import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { S3Client, PutObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';
import fs from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';
import { exec } from 'child_process';
import { promisify } from 'util';
import mime from 'mime-types';
import crypto from 'crypto';

const execAsync = promisify(exec);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Configuration
const PORT = process.env.PORT || 8082;
const PREVIEW_DIR = process.env.PREVIEW_DIR || path.join(__dirname, 'tmp', 'previews');
const NPM_CACHE_DIR = process.env.NPM_CACHE_DIR || path.join(__dirname, 'tmp', '.npm');

// Base template files for new projects
const baseFiles = {
  "index.html": `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Preview</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.jsx"></script>
  </body>
</html>`,

  "package.json": {
    name: "preview",
    private: true,
    version: "0.0.0",
    type: "module",
    scripts: {
      dev: "vite",
      build: "npm run lint && vite build",
      preview: "vite preview",
      lint: "eslint ."
    },
    dependencies: {
      "@questlabs/react-sdk": "^2.2.899",
      "@supabase/supabase-js": "^2.39.0",
      "react": "^18.3.1",
      "react-router-dom": "^7.1.0",
      "react-dom": "^18.3.1",
      "framer-motion": "^11.0.8",
      "react-icons": "^5.4.0",
      "echarts": "^5.5.0",
      "echarts-for-react": "^3.0.2",
      "date-fns": "4.1.0"
    },
    devDependencies: {
      "@eslint/js": "^9.9.1",
      "@vitejs/plugin-react": "^4.3.1",
      "eslint": "^9.9.1",
      "eslint-plugin-react-hooks": "^5.1.0-rc.0",
      "eslint-plugin-react-refresh": "^0.4.11",
      "globals": "^15.9.0",
      "autoprefixer": "^10.4.20",
      "postcss": "^8.4.49",
      "tailwindcss": "^3.4.17",
      "vite": "^5.4.2"
    }
  },

  "vite.config.js": `import { defineConfig } from 'vite';
    import react from '@vitejs/plugin-react';
    import path from 'path';
    import { componentGretaTagger } from "@questlabs/greta-tagger";

    export default defineConfig({
      plugins: [componentGretaTagger(), react()],
      resolve: {
        preserveSymlinks: true, // Important: Don't resolve symlinks to real path (fixes peer dep resolution)
        alias: {
          '@': path.resolve(__dirname, './src')
        }
      },
      server: {
        historyApiFallback: true,
      },
      build: {
        outDir: 'dist',
        sourcemap: false, // Disable source maps for faster builds
        minify: 'esbuild', // Use esbuild (faster than terser)
        target: 'es2015', // Modern browsers only
        rollupOptions: {
          output: {
            manualChunks(id) {
              // Split vendor libraries into separate chunks
              if (id.includes('node_modules')) {
                // React core libraries
                if (id.includes('react') || id.includes('react-dom') || id.includes('react-router')) {
                  return 'vendor-react';
                }
                // UI libraries
                if (id.includes('framer-motion') || id.includes('react-icons')) {
                  return 'vendor-ui';
                }
                // Chart libraries
                if (id.includes('echarts')) {
                  return 'vendor-charts';
                }
                // All other vendor libraries
                return 'vendor';
              }
            }
          }
        }
      },
    });
`,

  "postcss.config.js": `export default {
  plugins: {
    tailwindcss: {},
    autoprefixer: {},
  },
}`,

  "tailwind.config.js": `export default {
  content: [
    "./index.html",
    "./src/**/*.{js,jsx}",
  ],
  theme: {
    extend: {},
  },
  plugins: [],
}`,

  "src/main.jsx": `import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './index.css';

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>
);`,

  "src/index.css": `@tailwind base;
@tailwind components;
@tailwind utilities;`
};

// Configure AWS S3 client
const s3Client = new S3Client({
    region: process.env.AWS_REGION_CONFIG,
    credentials: {
        accessKeyId: process.env.AWS_A_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_A_SECRET_ACCESS_KEY
    }
});

const encryptionKey = crypto.pbkdf2Sync('QuestLabs', 'salt', 100000, 32, 'sha256');
const initializationVector = Buffer.from('e4f5d67a9c1b3f497b20c3ad4e6f89a1', 'hex');
const HEX_REGEX = /^[0-9a-fA-F]+$/;

function decryptIfEncrypted(value) {
  if (!value || typeof value !== 'string') return null;

  if (!HEX_REGEX.test(value)) return null;

  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-cbc',
      encryptionKey,
      initializationVector
    );

    let decrypted = decipher.update(value, 'hex', 'utf8');
    decrypted += decipher.final('utf8');

    return decrypted;
  } catch {
    return null;
  }
}

// Helper function to run shell commands
async function runCommand(command, cwd, env = {}) {
  console.log(`Running command: ${command} in ${cwd}`);
  try {
    let decryptKey = {};
    function buildDecryptedEnv(env = {}) {
      return Object.keys(env).reduce((acc, key) => {
        const decrypted = decryptIfEncrypted(env[key]);

        if (decrypted !== null) {
          acc[key] = decrypted;
        }

        return acc;
      }, {});
    }

    if (Object.keys(env).length > 0) {
      decryptKey = buildDecryptedEnv(env);
    }

    const { stdout, stderr } = await execAsync(command, {
      cwd,
      env: {
        ...process.env,
        ...decryptKey,
        HOME: process.env.HOME || NPM_CACHE_DIR,
        NPM_CONFIG_CACHE: NPM_CACHE_DIR,
      }
    });
    console.log('Command output:', stdout);
    if (stderr) console.error('Command stderr:', stderr);
    return stdout;
  } catch (error) {
    console.error(`Command failed: ${command}`, error);
    throw error;
  }
}

// Function to upload file to S3
async function uploadToS3(filePath, s3Key) {
  const fileContent = await fs.readFile(filePath);
  const contentType = mime.lookup(filePath) || 'application/octet-stream';

  const params = {
    Bucket: process.env.AWS_BUCKET_NAME,
    Key: s3Key,
    Body: fileContent,
    ContentType: contentType,
    CacheControl: 'max-age=31536000'
  };

  try {
    const command = new PutObjectCommand(params);
    const result = await s3Client.send(command);
    console.log(`Successfully uploaded ${s3Key} to S3`);
    return result;
  } catch (error) {
    console.error(`Failed to upload ${s3Key} to S3:`, error);
    throw error;
  }
}

// Function to clear a directory in S3
async function clearS3Directory(s3Prefix) {
  try {
    console.log(`Clearing S3 directory: ${s3Prefix}`);

    // List all objects with the given prefix
    let continuationToken;
    const objectsToDelete = [];

    do {
      const listCommand = new ListObjectsV2Command({
        Bucket: process.env.AWS_BUCKET_NAME,
        Prefix: s3Prefix,
        ContinuationToken: continuationToken
      });

      const listResult = await s3Client.send(listCommand);
      continuationToken = listResult.IsTruncated ? listResult.NextContinuationToken : null;

      if (listResult.Contents && listResult.Contents.length > 0) {
        objectsToDelete.push(...listResult.Contents.map(obj => ({ Key: obj.Key })));
      }
    } while (continuationToken);

    // Delete objects in batches (S3 allows max 1000 objects per delete request)
    if (objectsToDelete.length > 0) {
      const batchSize = 1000;
      for (let i = 0; i < objectsToDelete.length; i += batchSize) {
        const batch = objectsToDelete.slice(i, i + batchSize);

        const deleteCommand = new DeleteObjectsCommand({
          Bucket: process.env.AWS_BUCKET_NAME,
          Delete: {
            Objects: batch,
            Quiet: true
          }
        });

        await s3Client.send(deleteCommand);
        console.log(`Deleted ${batch.length} objects from S3`);
      }
      console.log(`Successfully cleared ${objectsToDelete.length} objects from ${s3Prefix}`);
    } else {
      console.log(`No objects found to delete in ${s3Prefix}`);
    }
  } catch (error) {
    console.error(`Failed to clear S3 directory ${s3Prefix}:`, error);
    throw error;
  }
}

// Function to recursively upload directory to S3
async function uploadDirectoryToS3(localDir, s3Prefix) {
  const files = await fs.readdir(localDir, { withFileTypes: true });
  const uploadPromises = [];

  for (const file of files) {
    const localPath = path.join(localDir, file.name);
    const s3Key = path.join(s3Prefix, file.name).replace(/\\/g, '/');

    if (file.isDirectory()) {
      uploadPromises.push(uploadDirectoryToS3(localPath, s3Key));
    } else {
      uploadPromises.push(uploadToS3(localPath, s3Key));
    }
  }

  return Promise.all(uploadPromises);
}

// Function to process and write files
async function processFiles(files, basePath) {
  const templateStart = Date.now();

  // First create base template files
  console.log('Creating base template files...');
  for (let [filePath, content] of Object.entries(baseFiles)) {
    const fullPath = path.join(basePath, filePath);
    await fs.ensureDir(path.dirname(fullPath));

    if (typeof content === 'object') {
      await fs.writeFile(fullPath, JSON.stringify(content, null, 2));
    } else {
      if (fullPath.includes('index.html')) {
        content = injectScripts(content);
      }
      await fs.writeFile(fullPath, content);
    }
    console.log(`Created template file: ${filePath}`);
  }
  console.log(`  ⏱️  Template files creation took: ${Date.now() - templateStart}ms`);

  // Then process user files
  const userFilesStart = Date.now();
  console.log('Processing user files...');
  for (const file of files) {
    const filePath = path.join(basePath, file.path);

     // SKIP VITE CONFIG - Always use the enforced version from baseFiles
     if (file.path === 'vite.config.js' || file.path === './vite.config.js') {
      console.log(`Skipping user vite.config.js - using enforced version`);
      continue;
    }

    if (file.path.includes('index.html')) {
      file.content = injectScripts(file.content);
    } else if (file.path.includes('App.jsx')) {
      file.content = replaceHashRouter(file.content);
    }

    if (file.type === "folder") {
      await fs.ensureDir(filePath);
      if (file.children?.length) {
        for (const childFile of file.children) {
          await processFiles([childFile], basePath);
        }
      }
    } else if (file.type === "file") {
      await fs.ensureDir(path.dirname(filePath));
      let content = file.content;

      // Handle markdown code blocks
      if (typeof content === 'string' && content.startsWith("```")) {
        content = content.split("\n").slice(1, -1).join("\n");
      }

      await fs.writeFile(filePath, content || '');
      console.log(`Processed file: ${file.path}`);
    }
  }
  console.log(`  ⏱️  User files processing took: ${Date.now() - userFilesStart}ms`);

  console.log('Enforcing vite.config.js...');
  const viteConfigPath = path.join(basePath, 'vite.config.js');
  await fs.writeFile(viteConfigPath, baseFiles['vite.config.js']);
  console.log('Enforced vite.config.js has been applied');
}

// Function to create preview build
async function createPreview(sitePath, id, isBeta = false, env) {
  const timings = {};

  try {
    // If isBeta, upload raw files first
    if (isBeta) {
      const uploadRawStart = Date.now();
      console.log('Uploading raw files to S3...');
      const filesPrefix = `previews/${id}/files`;
      await clearS3Directory(filesPrefix);
      await uploadDirectoryToS3(sitePath, filesPrefix);
      timings.upload_raw_files_ms = Date.now() - uploadRawStart;
      console.log(`  ⏱️  Upload raw files took: ${timings.upload_raw_files_ms}ms`);
    }

    // Smart dependency management:
    // 1. Always try symlink to template_node_modules first (4ms - instant!)
    // 2. If build fails due to missing deps → npm install → update template_node_modules
    // 3. Next build → symlink works instantly!
    const installStart = Date.now();
    const targetNodeModules = path.join(sitePath, 'node_modules');
    const templateNodeModules = path.join(__dirname, 'template_node_modules');

    console.log('Setting up node_modules...');

    // Remove target if already exists
    if (await fs.pathExists(targetNodeModules)) {
      await fs.remove(targetNodeModules);
    }

    // Check if we have a cached template_node_modules
    const hasTemplateCache = await fs.pathExists(templateNodeModules);

    if (hasTemplateCache) {
      // Create symlink to template_node_modules (super fast!)
      console.log('  → Creating symlink to template_node_modules...');
      try {
        await fs.symlink(templateNodeModules, targetNodeModules, 'junction');
        console.log('  ✓ Created junction link to template_node_modules');
      } catch (error) {
        console.log('  ⚠ Symlink failed:', error.message);
      }
    } else {
      console.log('  → No template_node_modules cache found, will install on build if needed');
    }

    timings.npm_install_ms = Date.now() - installStart;
    console.log(`  ⏱️  node_modules setup took: ${timings.npm_install_ms}ms`);

    // Build the project
    const buildStart = Date.now();
    console.log('Building project...');

    let buildSuccess = false;
    let retryCount = 0;
    const maxRetries = 1;

    while (!buildSuccess && retryCount <= maxRetries) {
      try {
        await runCommand('npm run build', sitePath, env);
        buildSuccess = true;
      } catch (buildError) {
        console.log('  ⚠ Build failed, checking if it\'s a missing dependency issue...');

        // Check if error is due to missing dependency
        const errorMsg = buildError.message || buildError.stderr || buildError.stdout || '';
        const isMissingDep = errorMsg.includes('failed to resolve import') ||
                            errorMsg.includes('Cannot find module') ||
                            errorMsg.includes('Rollup failed to resolve');

        if (isMissingDep && retryCount === 0) {
          console.log('  → Missing dependency detected, running npm install...');

          const targetNodeModules = path.join(sitePath, 'node_modules');
          const templateNodeModules = path.join(__dirname, 'template_node_modules');

          // Remove symlink if exists (need real directory for npm install)
          if (await fs.pathExists(targetNodeModules)) {
            await fs.remove(targetNodeModules);
          }

          // Run npm install to get all dependencies (without --legacy-peer-deps to get peer deps)
          const npmInstallStart = Date.now();
          console.log('  → Installing dependencies...');
          await runCommand('npm install', sitePath, env);
          const npmInstallTime = Date.now() - npmInstallStart;
          console.log(`  ✓ npm install completed in ${npmInstallTime}ms`);

          // Update template_node_modules cache
          console.log('  → Updating template_node_modules cache...');

          // Remove old cache if exists
          if (await fs.pathExists(templateNodeModules)) {
            await fs.remove(templateNodeModules);
          }

          // Move (not copy) to cache - much faster!
          await fs.move(targetNodeModules, templateNodeModules);
          console.log('  ✓ Moved node_modules to template_node_modules');

          // Create symlink from target to template
          await fs.symlink(templateNodeModules, targetNodeModules, 'junction');
          console.log('  ✓ Created symlink to template_node_modules');

          retryCount++;
          console.log('  → Retrying build...');
        } else {
          // Not a dependency issue or already retried, throw the original error
          throw buildError;
        }
      }
    }

    timings.vite_build_ms = Date.now() - buildStart;
    console.log(`  ⏱️  Vite build took: ${timings.vite_build_ms}ms`);

    const distPath = path.join(sitePath, 'dist');
    if (!await fs.pathExists(distPath)) {
      throw new Error('Build completed but dist folder not found');
    }

    // Upload to S3 - Upload to both locations
    const uploadS3Start = Date.now();
    console.log('Uploading to S3 (both locations)...');
    const s3Prefix1 = `previews/${id}/dist`;
    const s3Prefix2 = `previews/${id}`;

    // Upload to both paths in parallel
    await Promise.all([
      uploadDirectoryToS3(distPath, s3Prefix1),
      uploadDirectoryToS3(distPath, s3Prefix2)
    ]);
    timings.s3_upload_ms = Date.now() - uploadS3Start;
    console.log(`  ⏱️  S3 upload took: ${timings.s3_upload_ms}ms`);

    const runtimeCheckStart = Date.now();
    const split = id.split('chat-');
    const url = `https://preview-${split[1]}.greta.questera.ai`;
    const runtimeError = await getRuntimeErrors(url);
    timings.runtime_check_ms = Date.now() - runtimeCheckStart;
    console.log(`  ⏱️  Runtime check took: ${timings.runtime_check_ms}ms`);
    console.log(runtimeError);

    return {
      url,
      preview_id: id,
      s3_prefix: isBeta ?  s3Prefix1 : s3Prefix2,
      ...(runtimeError.success ? { runtimeError } : {}),
      build_timings: timings
    };
  } catch (error) {
    console.error('Preview creation failed:', error);
    throw error;
  }
}

async function getRuntimeErrors(url) {
  console.log("getRuntimeErrors");
  try {
    const response = await fetch("https://gio5n4apr6.execute-api.us-east-2.amazonaws.com/prod", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ url, isGretaRequest: true }),
    });

    const json = await response.json();

    return json;
  } catch (error) {
    console.log("getRuntimeErrors catch block");
    console.log(error);
    return {
      success: false,
    }
  }
}

function injectScripts(content) {
  let modifiedContent = content;

  const inspectorURL = `https://greta-preview.s3.us-east-2.amazonaws.com/previews/greta-scripts/inspector2.js`;
  const instrumentationURL = `https://quest-public-files-c.s3.us-east-2.amazonaws.com/greta-scripts/runtime-instrumentation-minified.js`

  // === Inject inspector script and "iframeLoaded" event script
  modifiedContent = modifiedContent.replace(
    /<\/body>/i,
    `
      <script src="${inspectorURL}"></script>
      <script
        src="${instrumentationURL}"
        data-init
        data-patch="fetch:post XMLHttpRequest:post"
        data-targetWindow="top"
        data-targetOrigin="*"
      ></script>
      <script>
        window.addEventListener("load", () => {
          setTimeout(() => {
            const el = document.querySelector("[data-greta-id]");
            window.parent.postMessage({
              type: "IFRAME_LOADED",
              found: !!el,
            }, "*");
          }, 1000);
        });
      </script>
    </body>`
  );

  return modifiedContent;
}

function replaceHashRouter(fileContent) {
  const hashRouterPattern = /HashRouter as Router/;
  const replacement = 'BrowserRouter as Router';
  return fileContent.replace(hashRouterPattern, replacement);
}

// Initialize Express app
const app = express();

// Middleware
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Main preview creation endpoint
app.post('/preview', async (req, res) => {
  let previewPath = null;
  const startTime = Date.now();

  try {
    console.log('Received preview request');
    console.log('⏱️  Start time:', new Date().toISOString());

    const { id, files, isBeta, env } = req.body;
    if (!id || !files) {
      return res.status(400).json({
        error: 'Missing required fields: id and files'
      });
    }

    // Set up directories
    const setupStart = Date.now();
    previewPath = path.join(PREVIEW_DIR, id);
    await fs.ensureDir(NPM_CACHE_DIR);
    await fs.ensureDir(previewPath);

    // Configure npm
    process.env.NPM_CONFIG_CACHE = NPM_CACHE_DIR;
    console.log(`⏱️  Directory setup took: ${Date.now() - setupStart}ms`);

    // Process files
    const processStart = Date.now();
    console.log('Processing files...');
    await processFiles(files, previewPath);
    console.log(`⏱️  File processing took: ${Date.now() - processStart}ms`);

    // Create preview
    const previewStart = Date.now();
    console.log('Creating preview...');
    const result = await createPreview(previewPath, id, isBeta, env);
    console.log(`⏱️  Preview creation took: ${Date.now() - previewStart}ms`);

    const totalTime = Date.now() - startTime;
    console.log(`⏱️  TOTAL TIME: ${totalTime}ms (${(totalTime / 1000).toFixed(2)}s)`);

    res.json({
      ...result,
      timing: {
        total_ms: totalTime,
        total_seconds: (totalTime / 1000).toFixed(2)
      }
    });

  } catch (error) {
    console.error('Error:', error);
    console.error('Stack:', error.stack);

    if (error.stdout) {
      error.message = `${error.message}\nBuild output: ${error.stdout}`;
    }

    res.status(500).json({
      error: error.message,
      details: error.stack,
    });
  } finally {
    // Cleanup
    if (previewPath) {
      try {
        await fs.remove(previewPath);
        console.log('Cleaned up preview directory');
      } catch (error) {
        console.error('Cleanup error:', error);
      }
    }
  }
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({
    error: 'Internal server error',
    message: err.message
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`Preview builder server running on port ${PORT}`);
  console.log(`Preview directory: ${PREVIEW_DIR}`);
  console.log(`NPM cache directory: ${NPM_CACHE_DIR}`);
  console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
});

