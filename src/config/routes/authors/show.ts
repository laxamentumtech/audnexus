import { FastifyInstance } from 'fastify'
import { z } from 'zod'

import { RequestGeneric } from '#config/typing/requests'
import AuthorShowHelper from '#helpers/routes/AuthorShowHelper'
import RouteCommonHelper from '#helpers/routes/RouteCommonHelper'

const IncludeSimilarSchema = z.enum(['0', '1']).optional()

async function _show(fastify: FastifyInstance) {
	fastify.get<RequestGeneric<{ includeSimilar?: string }>>(
		'/authors/:asin',
		async (request, reply) => {
			const asin = request.params.asin

			// Setup common helper first
			const routeHelper = new RouteCommonHelper(asin, request.query, reply)
			// Run common helper handler
			const handler = routeHelper.handler()
			// If handler reply code is not 200, return error
			if (handler.reply.statusCode !== 200) return handler.reply

			// Setup Helper
			const { redis } = fastify
			const includeSimilar = IncludeSimilarSchema.safeParse(request.query?.includeSimilar)
			if (!includeSimilar.success) routeHelper.throwBadQueryError('includeSimilar')
			const helper = new AuthorShowHelper(asin, handler.options, redis, {
				logger: request.log,
				includeSimilar:
					includeSimilar.data === '0'
						? undefined
						: includeSimilar.data === '1'
							? 'missing'
							: 'first'
			})

			// Call helper handler
			return helper.handler()
		}
	)
}

export default _show
