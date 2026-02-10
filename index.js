import { S3Client, PutObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';
import fs from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';
import { exec } from 'child_process';
import { promisify } from 'util';
import mime from 'mime-types';
import crypto from 'crypto';

const execAsync = promisify(exec);
const PREVIEW_DIR = '/tmp/previews';
const NPM_CACHE_DIR = '/tmp/.npm';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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
      build: "vite build",
      preview: "vite preview"
    },
    dependencies: {
      "react": "^19.2.0",
      "react-dom": "^19.2.0",
      "react-router": "^7.10.1",
      "react-icons": "^5.5.0",
      "framer-motion": "^12.23.26",
      "echarts": "^6.0.0",
      "echarts-for-react": "^3.0.5",
      "date-fns": "4.1.0"
    },
    devDependencies: {
      "@vitejs/plugin-react": "^5.1.1",
      "vite": "^7.2.4",
      "autoprefixer": "^10.4.20",
      "postcss": "^8.5.6",
      "tailwindcss": "^4.1.18"
    }
  },

  "vite.config.js": `import { defineConfig } from 'vite';
    import react from '@vitejs/plugin-react';
    import path from 'path';
    import { componentGretaTagger } from "@questlabs/greta-tagger";

    export default defineConfig({
      plugins: [componentGretaTagger(), react()],
      resolve: {
        alias: {
          '@': path.resolve(__dirname, './src')
        }
      },
      server: {
        historyApiFallback: true, // ✅ Add it here
      },
      build: {
        outDir: 'dist',
        sourcemap: true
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

const encryptionKey = crypto.pbkdf2Sync('QuestLabs', 'salt', 100000, 32, 'sha256')
const initializationVector = Buffer.from('e4f5d67a9c1b3f497b20c3ad4e6f89a1', 'hex')
const HEX_REGEX = /^[0-9a-fA-F]+$/

function decryptIfEncrypted(value) {
  if (!value || typeof value !== 'string') return null

  if (!HEX_REGEX.test(value)) return null

  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-cbc',
      encryptionKey,
      initializationVector
    )

    let decrypted = decipher.update(value, 'hex', 'utf8')
    decrypted += decipher.final('utf8')

    return decrypted
  } catch {
    return null
  }
}

// Helper function to run shell commands
async function runCommand(command, cwd, env = {}) {
  console.log(`Running command: ${command} in ${cwd}`);
  try {
    let decryptKey = {}
    function buildDecryptedEnv(env = {}) {
      return Object.keys(env).reduce((acc, key) => {
        const decrypted = decryptIfEncrypted(env[key])
    
        if (decrypted !== null) {
          acc[key] = decrypted
        }
    
        return acc
      }, {})
    }

    if (Object.keys(env).length > 0) {
      decryptKey = buildDecryptedEnv(env)
    }

    const { stdout, stderr } = await execAsync(command, {
      cwd,
      env: {
        ...process.env,
        ...decryptKey,
        HOME: '/tmp',
        NPM_CONFIG_CACHE: NPM_CACHE_DIR,
        // Add this line to use the layer's node_modules
        // NODE_PATH: '/opt/nodejs/node_modules',
        // PATH: `${cwd}/node_modules/.bin:/opt/nodejs/node_modules/.bin:${process.env.PATH}`,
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

  // Then process user files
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

  console.log('Enforcing vite.config.js...');
  const viteConfigPath = path.join(basePath, 'vite.config.js');
  await fs.writeFile(viteConfigPath, baseFiles['vite.config.js']);
  console.log('Enforced vite.config.js has been applied');

}

// Function to create preview build
async function createPreview(sitePath, id, isBeta = false, env) {
  try {
    // If isBeta, upload raw files first
    if (isBeta) {
      console.log('Uploading raw files to S3...');
      const filesPrefix = `previews/${id}/files`;
      await clearS3Directory(filesPrefix);
      await uploadDirectoryToS3(sitePath, filesPrefix);
    }

    // Create a symbolic link to use layer dependencies as base
    // console.log('Creating symbolic link to layer dependencies...');
    // await runCommand('ln -s /opt/nodejs/node_modules node_modules', sitePath);
    
    // Install any project-specific dependencies that might not be in the layer
    console.log('Installing any missing dependencies... @questlabs/greta-tagger');
    await runCommand('npm install @questlabs/greta-tagger --no-audit --prefer-offline --legacy-peer-deps', sitePath);
    
    // Build the project
    console.log('Building project...');
    await runCommand('npm run build', sitePath, env);
    
    const distPath = path.join(sitePath, 'dist');
    if (!await fs.pathExists(distPath)) {
      throw new Error('Build completed but dist folder not found');
    }

    // // Upload to S3
    // console.log('Uploading to S3...');
    // const s3Prefix = isBeta ? `previews/${id}/dist` : `previews/${id}`;
    // await uploadDirectoryToS3(distPath, s3Prefix);


    // Upload to S3 - Upload to both locations
    console.log('Uploading to S3 (both locations)...');
    const s3Prefix1 = `previews/${id}/dist`;
    const s3Prefix2 = `previews/${id}`;
    
    // Upload to both paths in parallel
    await Promise.all([
      uploadDirectoryToS3(distPath, s3Prefix1),
      uploadDirectoryToS3(distPath, s3Prefix2)
    ]);

    // const url = `${process.env.CDN_URL}/${s3Prefix2}/dist/index.html`;
    // const 
    const split = id.split('chat-');
    const url = `https://preview-${split[1]}.greta.questera.ai`;
    const runtimeError = await getRuntimeErrors(url);
    console.log(runtimeError);

    return {
      url,
      preview_id: id,
      s3_prefix: isBeta ?  s3Prefix1 : s3Prefix2,
      ...(runtimeError.success ? { runtimeError } : {}),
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
  // === Replace all <script type="module" ... src="./assets/...">
  // modifiedContent = modifiedContent.replace(
  //   /<script\s+type="module"(?:\s+crossorigin)?\s+src=["']\.\/assets\/([^"']+)["']><\/script>/gi,
  //   (_, asset) => `<script type="module" crossorigin src="./assets/${asset}"></script>`
  // );

  // === Replace all <link rel="stylesheet" ... href="./assets/...">
  // modifiedContent = modifiedContent.replace(
  //   /<link\s+rel="stylesheet"(?:\s+crossorigin)?\s+href=["']\.\/assets\/([^"']+)["']\s*\/?>/gi,
  //   (_, asset) => `<link rel="stylesheet" crossorigin href="./assets/${asset}">`
  // );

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

// Lambda handler
export const handler = async (event) => {
  let previewPath = null;
  
  try {
    console.log('Received event:', event);
    
    const { id, files, isBeta, env } = JSON.parse(event?.body || "{}");
    if (!id || !files) {
      throw new Error('Missing required fields: id and files');
    }

    // Set up directories
    previewPath = path.join(PREVIEW_DIR, id);
    await fs.ensureDir(NPM_CACHE_DIR);
    await fs.ensureDir(previewPath);
    
    // Configure npm
    process.env.NPM_CONFIG_CACHE = NPM_CACHE_DIR;
    process.env.HOME = '/tmp';
    
    // Process files
    console.log('Processing files...');
    await processFiles(files, previewPath);

    // Create preview
    console.log('Creating preview...');
    const result = await createPreview(previewPath, id, isBeta, env);

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(result)
    };

  } catch (error) {
    console.error('Error:', error);
    console.error('Stack:', error.stack);

    if (error.stdout) {
      error.message = `${error.message}\nBuild output: ${error.stdout}`;
    }
    
    return {
      statusCode: 500,
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        error: error.message,
        details: error.stack,
        eventId: event.id,
      })
    };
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
};
