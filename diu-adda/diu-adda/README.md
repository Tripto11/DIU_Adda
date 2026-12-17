# DIU_ADDA — Render Deploy Guide (Roman Bangla)

Anonymous random chat for Daffodilians. Made By TRIPTO (CSE_252)

## Step 1: GitHub e upload
1. github.com e login kore **New repository** banao, naam dao `DIU_ADDA`
2. Ei folder er shob file upload koro (`server.js`, `package.json`, `render.yaml`, `public` folder, `README.md`)
   - Zip ta age unzip kore nio, tarpor vitore file gula upload koro

## Step 2: Render e deploy
1. render.com e giye GitHub diye sign up / login koro
2. **New +** button e click kore **Web Service** select koro
3. Tomar `DIU_ADDA` GitHub repo ta connect koro
4. Settings:
   - **Name:** diu-adda
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Plan:** Free
5. **Create Web Service** click koro, 2-3 minute wait koro
6. Upre link ashbe, jemon `https://diu-adda.onrender.com` — ei link tai campus e share koro

## Note
- Free plan e site majhe majhe ghumiye jay, prothom khulte 30-50 second lagte pare. Eta normal.
- Duijon ekshathe Start chatting dilei match hobe. Ekjon hole waiting dekhabe.
- Report & block, Next, End, typing indicator, online count — shob ache.
- Kono database nai, chat save hoy na. Server restart hole report list reset hoy.

## Local e chalate chaile
```
npm install
npm start
```
Tarpor browser e http://localhost:3000
