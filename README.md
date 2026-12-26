# Manara ECS

**Projet Saa 06 · Microservices conteneurisés sur AWS ECS Fargate**

Auteur : **Meryam EL QEMARY**  
Objectif : démontrer la conception, le déploiement, l'observabilité et la mise à jour d'une application microservices sur AWS.

Manara est une application de démonstration permettant à un utilisateur de se connecter, de créer une commande et de consulter sa confirmation dans une boîte de réception. Le même contrat applicatif est exécuté :

- comme un processus monolithique local ;
- comme trois services HTTP indépendants ;
- comme trois services ECS Fargate déployés sur AWS.

> [!NOTE]
> Les tests HTTP locaux et les assertions CDK sont inclus et validés dans ce dépôt. Le déploiement AWS, les déploiements canari, les alarmes réelles et les traces X-Ray doivent être vérifiés dans le compte AWS cible.

---

## Sommaire

- [Présentation](#présentation)
- [Architecture](#architecture)
- [Microservices](#microservices)
- [API HTTP](#api-http)
- [Persistance](#persistance)
- [Observabilité](#observabilité)
- [Infrastructure AWS](#infrastructure-aws)
- [Pipeline CI/CD](#pipeline-cicd)
- [Structure du dépôt](#structure-du-dépôt)
- [Prérequis](#prérequis)
- [Exécution locale](#exécution-locale)
- [Tests](#tests)
- [Déploiement AWS](#déploiement-aws)
- [Validation après déploiement](#validation-après-déploiement)
- [Sécurité](#sécurité)
- [Limites et évolutions](#limites-et-évolutions)
- [Suppression des ressources](#suppression-des-ressources)

---

## Présentation

Manara implique trois domaines fonctionnels :

| Domaine | Responsabilité |
|---|---|
| Auth | Authentifier le compte de démonstration et gérer les sessions |
| Orders | Valider une commande, persister les données et demander une confirmation |
| Notifications | Créer et exposer la confirmation liée à une commande |

L'application Node.js est emballée dans une seule image Docker. La variable d'environnement `SERVICE` détermine les routes disponibles au démarrage :

- `SERVICE=mono` : tous les domaines partagent un même processus ;
- `SERVICE=auth` : service d'authentification ;
- `SERVICE=orders` : service de commandes ;
- `SERVICE=notifications` : service de notifications.

Ce fonctionnement permet de tester les deux modèles sans dupliquer le code métier.

---

## Architecture

![Architecture AWS ECS Fargate de Manara](docs/architecture.png)

### Flux principal

1. Le client atteint l'Application Load Balancer par HTTPS.
2. La règle du listener route la requête vers le service correspondant.
3. Les tâches ECS sont privées et accessibles par IP dans les sous-réseaux privés.
4. Orders valide le token auprès d'Auth.
5. Orders persiste la commande dans DynamoDB.
6. Orders appelle Notifications.
7. Notifications persiste sa confirmation dans sa propre table DynamoDB.
8. Les traces sont envoyées au sidecar AWS Distro for OpenTelemetry, puis à AWS X-Ray.

```mermaid
flowchart LR
    Client[Client HTTPS] --> ALB[Application Load Balancer]

    ALB -->|/api/auth/*| Auth[Auth - ECS Fargate]
    ALB -->|/api/orders/*| Orders[Orders - ECS Fargate]
    ALB -->|/api/notifications/*| Notifications[Notifications - ECS Fargate]

    Auth --> Redis[(ElastiCache Redis)]
    Orders -->|Validation de session| Auth
    Orders --> OrdersDB[(DynamoDB Orders)]
    Orders -->|Création interne| Notifications
    Notifications --> NotificationsDB[(DynamoDB Notifications)]
    Notifications -->|Lecture interne| Auth

    Auth -.-> XRay[AWS X-Ray]
    Orders -.-> XRay
    Notifications -.-> XRay
```

### Découvertes des services

AWS Cloud Map fournit les noms privés :

- `auth.manara.internal`
- `orders.manara.internal`
- `notifications.manara.internal`

Le TTL DNS est fixé à 10 secondes. Les communications sont ciblées sur le port interne `8080`.

---

## Microservices

### Auth

Le service Auth :

- vérifie l'utilisateur de démonstration ;
- vérifie le mot de passe via `timingSafeEqual` ;
- génère un UUID opaque ;
- stocke une clé dérivée du token dans Redis ;
- attribue une durée de vie de 900 secondes ;
- valide les Bearer tokens lors des appels internes.

Les routes publiques exposées sont :

```text
POST /api/auth/login
```

La route privée d'authentification est :

```text
POST /internal/session
```

Elle utilise une clé interne partagée et ne doit pas être appelée directement depuis Internet.

### Orders

Le service Orders :

- vérifie l'existence du Bearer token ;
- demande l'identité à Auth ;
- valide `sku` avec une expression régulière ;
- exige un entier `qty` entre 1 et 100 ;
- persiste la commande ;
- appelle Notifications ;
- retourne `confirmed` ou `unconfirmed` selon le résultat de cet appel.

Une notification indisponible ne supprime pas une commande déjà enregistrée.

### Notifications

Le service Notifications :

- reçoit l'identifiant de la commande et son propriétaire ;
- écrit une entrée `Order confirmed` ;
- valide Auth lors de la consultation ;
- vérifie que l'utilisateur est propriétaire de la notification.

Le stockage principal est DynamoDB en mode AWS. Redis est utilisé comme substitution locale avec un préfixe dédié aux notifications.

---

## API HTTP

### Connexion

```http
POST /api/auth/login
Content-Type: application/json

{
  "user": "demo",
  "password": "<mot-de-passe>"
}
```

Réponse attendue :

```json
{
  "token": "<uuid>",
  "expiresIn": 900
}
```

### Création d'une commande

```http
POST /api/orders
Authorization: Bearer <token>
Content-Type: application/json

{
  "sku": "INPT",
  "qty": 2
}
```

Réponse attendue :

```json
{
  "id": "<uuid>",
  "sku": "INPT",
  "qty": 2,
  "user": "demo",
  "notification": "confirmed"
}
```

### Consultation d'une commande

```http
GET /api/orders/<id>
Authorization: Bearer <token>
```

### Consultation d'une notification

```http
GET /api/notifications/<id>
Authorization: Bearer <token>
```

### Codes de retour

| Code | Signification |
|---:|---|
| 200 | Requête réussie |
| 201 | Commande créée |
| 400 | Payload ou quantité invalide |
| 401 | Token absent ou session invalide |
| 403 | Clé interne absente ou incorrecte |
| 404 | Route ou ressource inexistante |
| 413 | Payload supérieur à 8192 octets |
| 503 | Dépendance ou stockage indisponible |

Toutes les réponses contiennent `x-trace-id` lorsque le serveur a initialisé une trace.

---

## Persistance

### Redis local

Le mode local utilise Redis 7 :

- la durée des données est limitée à une heure ;
- les sessions commencent par `session:` ;
- les notifications locales commencent par `note:` ;
- les commandes sont stockées directement avec leur UUID ;
- Redis est désactivé dans les modules Orders/Notifications lorsque `TABLE` est défini.

### DynamoDB AWS

Orders et Notifications possèdent deux tables DynamoDB distinctes :

- partition key : `id`;
- clé de type chaîne ;
- facturation à la demande ;
- lecture fortement cohérente ;
- politiques IAM limitées à `GetItem` et `PutItem`.

Auth utilise ElastiCache Redis plutôt que DynamoDB.

### ElastiCache Redis

Redis est déployé en :

- Multi-AZ ;
- failover automatique ;
- chiffrement au repos ;
- chiffrement en transit ;
- authentification par jeton ;
- sous-réseaux isolés.

---

## Observabilité

### Traces distribuées

Le module [app/trace.js](app/trace.js) utilise OpenTelemetry avec :

- identifiant compatible AWS X-Ray ;
- propagation du contexte entre HTTP ;
- export OTLP vers `127.0.0.1:4318` ;
- sidecar AWS OpenTelemetry Collector ;
- exporteur AWS X-Ray.

### Logs

Les conteneurs écrivent dans CloudWatch Logs :

- service ;
- statut HTTP ;
- identifiant de trace.

Chaque service conserve les logs pendant une semaine.

### Métriques et alarmes

Six alarmes ALB surveillent les réponses `5xx` des six target groups blue/green.

Une alarme se déclenche lorsqu'au moins trois erreurs sont observées en une minute.

---

## Infrastructure AWS

L'infrastructure est définie dans [infra/main.js](infra/main.js) avec AWS CDK.

### Réseau

- VPC : `10.60.0.0/16` ;
- deux zones de disponibilité ;
- sous-réseaux publics ;
- sous-réseaux privés avec sortie Internet ;
- sous-réseaux isolés pour Redis ;
- deux NAT gateways ;
- aucune IP publique sur les tâches ECS.

### Répartition du trafic

- Application Load Balancer Internet-facing ;
- listener HTTPS sur le port 443 ;
- certificat ACM ;
- restriction à une IPv4 `/32` ;
- routes spécifiques par chemin ;
- réponse 404 pour les autres chemins.

### ECS

Chaque service possède :

- deux tâches souhaitées ;
- capacité FARGATE ;
- réseau `awsvpc` ;
- port 8080 ;
- probe `/health` ;
- period de grace de 60 secondes ;
- contrôleur de déploiement CodeDeploy.

### Secrets

Secrets Manager contient :

- clé interne commune ;
- mot de passe du compte demo ;
- jeton Redis.

Le mot de passe et le jeton ne sont jamais utilisés comme configuration codée en dur dans la stack.

### Contrôles IAM

- les rôles d'exécution récupèrent les images, secrets et logs ;
- les rôles de tâches permettent les écritures X-Ray ;
- Orders peut utiliser ses seules opérations DynamoDB ;
- Notifications peut utiliser ses seules opérations DynamoDB ;
- Redis est limité aux accès du service Auth.

---

## Pipeline CI/CD

Le pipeline AWS porte le nom `manara` et contient trois étapes :

```text
GitHub -> CodeBuild / ECR -> CodeDeploy -> ECS
```

### Source

GitHub est connecté via AWS CodeConnections. Les branches suivies sont configurées sur `main`.

### Build

CodeBuild :

1. installe les dépendances ;
2. construit l'image Docker ;
3. pousse une image immuable dans ECR ;
4. récupère les task definitions ECS ;
5. remplace uniquement l'image applicative ;
6. produit trois fichiers de tâche et le template AppSpec.

### Scan d'image

Le dépôt ECR active le scan des images à la publication. Le scan fournit une analyse des vulnérabilités, mais il n'est pas configuré comme gate bloquant dans le pipeline.

### Déploiement

Les services utilisent des déploiements blue/green CodeDeploy :

- canari à 10 % pendant cinq minutes ;
- surveillance des alarmes ;
- rollback automatique en cas d'échec ;
- conservation de l'ancien task set pendant cinq minutes ;
- déploiement séquentiel Auth, Notifications puis Orders.

### Application d'une nouvelle version

```text
Push main
  -> pipeline déclenché
  -> build et test
  -> image immutable
  -> remplacement de l'image ECS
  -> canari
  -> validation
  -> bascule du listener
  -> suppression progressive de l'ancien déploiement
```

---

## Structure du dépôt

```text
.
├── app/
│   ├── server.js          # Application HTTP et logique des trois services
│   ├── trace.js           # Configuration OpenTelemetry
│   ├── Dockerfile         # Image applicative Node.js
│   ├── package.json       # Dépendances applicatives
│   └── package-lock.json
├── infra/
│   └── main.js            # Stack AWS CDK
├── scripts/
│   ├── test.sh            # Lance Redis et les tests
│   ├── test.mjs           # Contrats locaux mono/distribué
│   ├── audit.js           # Assertions sur le template CDK synthétisé
│   ├── build.sh           # Construction et packaging ECS
│   ├── deploy.sh          # Provisionnement AWS
│   ├── publish.sh         # Publication GitHub
│   └── smoke.sh           # Validation HTTPS après déploiement
├── docs/
│   ├── architecture.png   # Schéma d'architecture
│   ├── tests.txt          # Résultats des tests locaux
│   └── audit.txt          # Résultats de l'audit CDK
├── compose.yaml           # Exécution Redis + trois services
├── appspec.yaml           # AppSpec CodeDeploy ECS
├── buildspec.yml          # Configuration CodeBuild
├── cdk.json               # Configuration CDK
├── package.json           # Dépendances CDK
└── README.md
```

---

## Prérequis

### Local

- Linux ou WSL2 ;
- Node.js 24 ;
- npm ;
- Docker Compose v2 ;
- Redis 7 ;
- Bash ;
- `jq` ;
- `curl`.

Les ports locaux suivants doivent être disponibles :

```text
16479  Redis
18080  Mode mono
18081  Auth
18082  Orders
18083  Notifications
```

### AWS

- AWS CLI v2 ;
- compte AWS isolé ;
- budget configuré ;
- AWS CDK ;
- Docker ;
- GitHub CLI ;
- Git ;
- certificat ACM valide ;
- connexion GitHub CodeConnections disponible ;
- domaine ou sous-domaine autorisé.

---

## Exécution locale

Installer les dépendances :

```bash
npm ci
npm ci --prefix app --ignore-scripts
```

Construire et démarrer les trois services :

```bash
export INTERNAL_KEY="$(openssl rand -hex 24)"
export DEMO_PASSWORD="$(openssl rand -hex 16)"

docker compose up -d --build
docker compose ps
```

Attendre que les trois endpoints `/health` répondent avec `200`.

Se connecter :

```bash
TOKEN="$(
  jq -nc '{user:"demo",password:env.DEMO_PASSWORD}' |
  curl -fsS \
    -H 'Content-Type: application/json' \
    -d @- \
    http://localhost:8081/api/auth/login |
  jq -er '.token'
)"
```

Créer une commande :

```bash
ORDER_ID="$(
  curl -fsS \
    -H "Authorization: Bearer ${TOKEN}" \
    -H 'Content-Type: application/json' \
    -d '{"sku":"INPT","qty":2}' \
    http://localhost:8082/api/orders |
  jq -er '.id'
)"
```

Lire les ressources :

```bash
curl -fsS \
  -H "Authorization: Bearer ${TOKEN}" \
  "http://localhost:8082/api/orders/${ORDER_ID}"

curl -fsS \
  -H "Authorization: Bearer ${TOKEN}" \
  "http://localhost:8083/api/notifications/${ORDER_ID}"
```

Arrêter l'environnement :

```bash
docker compose down -v
unset TOKEN INTERNAL_KEY DEMO_PASSWORD
```

---

## Tests

### Suite locale

```bash
npm test
```

Cette commande :

- démarre un Redis temporaire ;
- teste le mode mono ;
- teste le mode distribué ;
- remplace Auth puis vérifie la conservation de la session ;
- arrête Notifications puis vérifie une commande non confirmée ;
- vérifie les erreurs d'authentification et de validation ;
- vérifie les traces HTTP ;
- teste le démarrage Orders/Notifications avec Redis inaccessible lorsqu'une table DynamoDB est configurée.

### Synthèse CDK

```bash
npm run synth
```

Cette commande produit les templates CloudFormation dans `cdk.out`.

### Audit de l'infrastructure synthétisée

```bash
node scripts/audit.js
```

L'audit vérifie notamment :

- trois services ECS ;
- trois task definitions ;
- trois registres Cloud Map ;
- six target groups ;
- six alarmes ;
- trois groupes de déploiement CodeDeploy ;
- trois secrets ;
- deux tables DynamoDB ;
- un groupe ElastiCache ;
- deux NAT gateways ;
- la désactivation des IP publiques.

---

## Déploiement AWS

### 1. Configurer les variables

```bash
export AWS_REGION=eu-west-3
export AWS_DEFAULT_REGION="$AWS_REGION"
export OWNER="<utilisateur-github>"
export REPOSITORY="manara-ecs"
export CLIENT_CIDR="<adresse-ipv4-publique>/32"
export CERT_ARN="<arn-acm>"
export CONNECTION_ARN="<arn-codeconnections>"
```

Vérifier l'identité AWS :

```bash
aws sts get-caller-identity
```

Le certificat ACM doit correspondre au domaine utilisé. La connexion GitHub doit être disponible dans la même région.

### 2. Provisionner

```bash
bash scripts/deploy.sh
```

Le script :

1. vérifie les paramètres ;
2. exécute le bootstrap CDK ;
3. déploie le registre ECR ;
4. construit et publie l'image de démarrage `seed` ;
5. déploie la plateforme AWS ;
6. écrit les sorties dans `outputs.json`.

Le déploiement peut générer des coûts liés à ECS, ALB, NAT gateways, ElastiCache, DynamoDB, logs, pipeline et CodeDeploy.

### 3. Configurer le DNS

Lire l'adresse cible de l'ALB :

```bash
jq -r '.ManaraPlatform.AliasTarget' outputs.json
```

Créer pour le sous-domaine certifié :

- un CNAME vers l'adresse ALB ; ou
- un enregistrement alias Route 53 vers l'ALB.

### 4. Tester

```bash
export BASE="https://api.example.org"
bash scripts/smoke.sh
```

Le script récupère le mot de passe depuis Secrets Manager, se connecte, crée une commande puis vérifie la commande et la notification.

---

## Validation après déploiement

### Services ECS

```bash
aws ecs describe-services \
  --cluster manara \
  --services auth orders notifications \
  --query 'services[].[serviceName,runningCount,desiredCount]'
```

Les valeurs attendues sont `2/2` pour chaque service.

### Pipeline

```bash
aws codepipeline get-pipeline-state --name manara
```

### Smoke test

```bash
bash scripts/smoke.sh
```

### Observabilité

Vérifier dans AWS :

- les logs CloudWatch de chaque service ;
- la carte de traces X-Ray ;
- la présence d'une trace commune Orders → Auth ;
- la présence d'une trace commune Orders → Notifications ;
- les spans du sidecar AWS OpenTelemetry.

Un seul healthcheck ECS répondant avec succès ne garantit pas que les traces quittent le réseau correctement.

### Déploiement canari

Pendant un déploiement CodeDeploy :

1. confirmer le trafic canari vers 10 % ;
2. vérifier les cibles vertes ;
3. attendre les cinq minutes de validation ;
4. vérifier les alarmes HTTP 5xx ;
5. attendre la bascule ;
6. conserver temporairement les anciennes tâches pour rollback.

Le DNS ne suit pas les poids du déploiement ALB. Les contrats de service doivent donc rester compatibles entre versions.

---

## Sécurité

### Contrôles présents

- ALB HTTPS ;
- restriction du traffic d'entrée à une IPv4 `/32` ;
- tâches ECS sans IP publique ;
- secrets dans AWS Secrets Manager ;
- Redis avec chiffrement ;
- Redis dans des sous-réseaux isolés ;
- rôles IAM séparés ;
- clés internes pour les routes privées ;
- données des notifications vérifiées par propriétaire ;
- absence de stockage réel de données personnelles dans cet exemple ;
- comparaison du mot de passe à temps constant ;
- réponses sans cache HTTP ;
- payload limité à 8192 octets.

### Limitations

- les communications ECS internes utilisent HTTP en clair ;
- le compte demo est partagé ;
- aucun MFA ou fournisseur d'identité externe n'est intégré ;
- l'ordre des commandes et notifications n'est pas transactionnel ;
- le code ne fournit pas de retry durable ;
- aucune clé d'idempotence n'est fournie ;
- Redis est utilisé comme stockage de session, pas comme base durable ;
- la clé partagée n'est pas automatiquement tournée.

Pour un environnement de production, un transport chiffré interne, une identité robuste, une rotation des secrets et une politique IAM plus restrictive sont nécessaires.

---

## Limites et évolutions

### Notifications

Une notification peut échouer après l'enregistrement d'une commande. Le champ `unconfirmed` indique l'incertitude, pas un échec persistant suivable.

Évolutions recommandées :

- outbox transactionnelle ;
- worker de livraison ;
- retry exponentiel ;
- dead-letter queue ;
- reconciliation périodique ;
- journal des événements.

### Idempotence

Une même requête de création pourrait produire plusieurs commandes si elle est renvoyée.

Ajouter :

- clé `Idempotency-Key` ;
- stockage du résultat de chaque tentative ;
- expiration et nettoyage des clés.

### Sécurité

Avant toute charge réelle :

- remplacer le compte demo par un fournisseur OIDC ;
- utiliser des tokens courts ;
- appliquer une rotation automatisée ;
- activer mTLS ;
- restreindre davantage les rôles IAM ;
- chiffrer les logs contenant des identifiants ;
- ajouter une gestion des consentements et des données personnelles.

### Docker

La plateforme utilise un tag image de démarrage flottant. Pour la production :

- remplacer `latest` ou `seed` par un digest ;
- conserver uniquement les images approuvées ;
- rendre les scans bloquants ;
- signer les artefacts ;
- définir une politique de rétention ECR.

---

## Suppression des ressources

Sauvegarder les données nécessaires avant suppression.

1. Supprimer l'entrée DNS du sous-domaine.
2. Arrêter toute exécution du pipeline.
3. Lancer :

```bash
bash scripts/deploy.sh destroy
```

Puis vérifier :

- CloudFormation ;
- NAT gateways ;
- adresses publiques ;
- cache Redis ;
- Application Load Balancer ;
- logs CloudWatch ;
- buckets d'artefacts ;
- secrets ;
- images ECR ;
- tables DynamoDB ;
- ressources de bootstrap ;
- connexions GitHub externes ;
- certificats ACM dédiés au laboratoire.
