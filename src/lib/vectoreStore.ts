import pg from 'pg'
import config from '../config'
import{ PGVectorStore} from '@langchain/pgvector'
import { embeddings } from './llm'


const vectorPool = new pg.Pool({
  connectionString: config.database_url,
  max: 10,
  connectionTimeoutMillis: 5_000,
  idleTimeoutMillis:10_000,
  keepAlive:true
})


vectorPool.on('error',(err)=>{
  console.log("vector store : idle database connection error", err.message)
})

export const vectorStore = new PGVectorStore(embeddings, {
  pool: vectorPool,
  tableName: "unicore_embedding",
  columns:{
    idColumnName:"id",
    vectorColumnName:"embedding",
    contentColumnName:"content",
    metadataColumnName:"metadata"
  },
  distanceStrategy:"cosine"

});

/** Release all pooled vector-store connections during graceful shutdown. */
export const closeVectorStore = async (): Promise<void> => {
  await vectorPool.end()
}
