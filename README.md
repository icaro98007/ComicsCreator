# ComicsCreator

Generador local de cómics por páginas con guionización asistida por LLM, extracción de rasgos desde imagen guía mediante modelo de visión y renderizado de viñetas con ComfyUI, sin depender de APIs externas de pago para texto o imágenes.

## Arquitectura y flujo de trabajo

- **Frontend (React + TypeScript + Vite):**
  - `Setup.tsx`: Carga del personaje principal (`HERO`), co-estrella (`CO-STAR`), historia base (`.txt`, `.md`, `.pdf`), selección de género, idioma, premisa personalizada y modo novela.
  - `Book.tsx` / `Panel.tsx`: Lectura interactiva de páginas, decisiones narrativas, reintento por página y exportación del número completo a PDF con `jsPDF`.
  - `genaiProxy.ts`: Proxy cliente hacia los endpoints locales del servidor Express.
- **Backend (`server.ts` / Express):**
  - Enruta las solicitudes de guion, diálogos y chat hacia **Ollama** (`qwen2.5:14b`), completando diálogos o narraciones cuando faltan campos.
  - Analiza imágenes guía (`inlineData`) con un modelo de visión en Ollama (`moondream` por defecto) para mantener los rasgos del personaje principal (`HERO`) en el guion y en las escenas.
  - Selecciona automáticamente el perfil de modelo y parámetros de muestreo en **ComfyUI** (`comic_panel_api.json`) según el género (`Illustrious-XL-v0.1`, `CHEYENNE_v20`, `Juggernaut-XL`, `ponyDiffusionV6XL_v6`), con respaldo automático a panel SVG si ComfyUI no responde.

## Requisitos previos

1. **Node.js** y dependencias instaladas (`npm install`).
2. **Ollama** corriendo en `http://localhost:11434` con:
   - Modelo de texto: `qwen2.5:14b`
   - Modelo de visión: `moondream`
3. **ComfyUI** ejecutándose en `http://127.0.0.1:8188` con:
   - Workflow API en la raíz del proyecto: `comic_panel_api.json`
   - Checkpoints descargados en la carpeta configurada en `COMFY_CHECKPOINTS_DIR`.

## Configuración (`.env`)

Crea un archivo `.env` en la raíz del proyecto (excluido por `.gitignore`):

```env
PORT=3000
OLLAMA_URL=http://localhost:11434
OLLAMA_MODEL=qwen2.5:14b
OLLAMA_VISION_MODEL=moondream
COMFYUI_URL=[http://127.0.0.1:8188](http://127.0.0.1:8188)
COMFY_CHECKPOINTS_DIR=D:\AI\ComfyUI\ComfyUI\models\checkpoints
COMFY_GUIDE_ANCHOR=consistent character design, clear proportions