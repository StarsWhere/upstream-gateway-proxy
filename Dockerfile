FROM node:20-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY gateway.mjs ./

EXPOSE 9000

CMD ["npm", "run", "start"]
