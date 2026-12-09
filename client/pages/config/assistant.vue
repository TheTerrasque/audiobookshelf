<template>
  <div>
    <app-settings-content :header-text="$strings.HeaderAssistant" :description="$strings.MessageAssistantSettingsHelp">
      <form @submit.prevent="save">
        <div class="mb-3">
          <ui-text-input-with-label v-model="form.assistantEndpoint" :disabled="saving" :label="$strings.LabelAssistantEndpoint" placeholder="http://localhost:8080/v1" />
          <p class="text-xs text-gray-400 px-1 pt-1">{{ $strings.LabelAssistantEndpointHelp }}</p>
        </div>
        <div class="flex flex-wrap -mx-1 mb-3">
          <div class="w-full md:w-1/2 px-1">
            <p class="px-1 text-sm font-semibold">{{ $strings.LabelAssistantModel }}</p>
            <input v-model="form.assistantModel" list="assistant-models" :disabled="saving" class="w-full rounded-sm bg-primary text-gray-200 border border-gray-600 px-3 py-2 outline-hidden focus:border-gray-400" />
            <datalist id="assistant-models">
              <option v-for="m in models" :key="m" :value="m" />
            </datalist>
          </div>
          <div class="w-full md:w-1/2 px-1">
            <ui-text-input-with-label v-model="form.assistantApiKey" type="password" :disabled="saving" :label="$strings.LabelApiKey" :placeholder="apiKeySet ? $strings.LabelAssistantApiKeySaved : $strings.LabelOptional" />
          </div>
        </div>
        <div class="mb-3 px-1">
          <div class="flex items-center">
            <ui-toggle-switch v-model="form.assistantVision" :disabled="saving" :label="$strings.LabelAssistantVision" />
            <p class="pl-4 text-sm">{{ $strings.LabelAssistantVision }}</p>
          </div>
          <p class="text-xs text-gray-400 pt-1">{{ $strings.LabelAssistantVisionHelp }}</p>
        </div>
        <div class="mb-3">
          <ui-textarea-with-label v-model="form.assistantInstructions" :rows="3" :disabled="saving" :label="$strings.LabelAssistantInstructions" />
          <p class="text-xs text-gray-400 px-1 pt-1">{{ $strings.LabelAssistantInstructionsHelp }}</p>
        </div>

        <p v-if="testMessage" class="text-sm px-1 pb-2" :class="testOk ? 'text-success' : 'text-error'">{{ testMessage }}</p>

        <div class="flex items-center justify-between pt-2">
          <div class="flex items-center">
            <ui-btn type="button" :loading="testing" :disabled="saving || !serverSettings.assistantEndpoint || hasUpdates" @click="test">{{ $strings.ButtonTest }}</ui-btn>
            <ui-btn v-if="apiKeySet" type="button" class="ml-2" :disabled="saving" @click="clearApiKey">{{ $strings.ButtonRemoveApiKey }}</ui-btn>
          </div>
          <ui-btn type="submit" :loading="saving" :disabled="!hasUpdates">{{ $strings.ButtonSave }}</ui-btn>
        </div>
      </form>
    </app-settings-content>
  </div>
</template>

<script>
export default {
  asyncData({ store, redirect }) {
    if (!store.getters['user/getIsAdminOrUp']) {
      redirect('/')
    }
  },
  data() {
    return {
      form: {
        assistantEndpoint: '',
        assistantModel: '',
        assistantApiKey: '',
        assistantInstructions: '',
        assistantVision: false
      },
      models: [],
      saving: false,
      testing: false,
      testMessage: '',
      testOk: false
    }
  },
  computed: {
    serverSettings() {
      return this.$store.state.serverSettings || {}
    },
    apiKeySet() {
      return !!this.serverSettings.assistantApiKeySet
    },
    hasUpdates() {
      const s = this.serverSettings
      return (this.form.assistantEndpoint || '').trim() !== (s.assistantEndpoint || '') || (this.form.assistantModel || '').trim() !== (s.assistantModel || '') || (this.form.assistantInstructions || '').trim() !== (s.assistantInstructions || '') || !!this.form.assistantVision !== !!s.assistantVision || !!this.form.assistantApiKey
    }
  },
  methods: {
    init() {
      const s = this.serverSettings
      this.form = {
        assistantEndpoint: s.assistantEndpoint || '',
        assistantModel: s.assistantModel || '',
        assistantApiKey: '',
        assistantInstructions: s.assistantInstructions || '',
        assistantVision: !!s.assistantVision
      }
    },
    async save() {
      const payload = {
        assistantEndpoint: this.form.assistantEndpoint.trim() || null,
        assistantModel: this.form.assistantModel.trim() || null,
        assistantInstructions: this.form.assistantInstructions.trim() || null,
        assistantVision: !!this.form.assistantVision
      }
      if (this.form.assistantApiKey) payload.assistantApiKey = this.form.assistantApiKey
      this.saving = true
      const result = await this.$store.dispatch('updateServerSettings', payload)
      this.saving = false
      if (result?.error) {
        this.$toast.error(result.error)
        return
      }
      this.$toast.success(this.$strings.ToastServerSettingsUpdateSuccess)
      this.init()
    },
    async clearApiKey() {
      this.saving = true
      const result = await this.$store.dispatch('updateServerSettings', { assistantApiKey: null })
      this.saving = false
      if (result?.error) this.$toast.error(result.error)
      this.init()
    },
    async test() {
      this.testing = true
      this.testMessage = ''
      try {
        const data = await this.$axios.$get('/api/assistant/models')
        this.models = data.models || []
        this.testOk = true
        this.testMessage = this.$getString('MessageAssistantConnected', [this.models.length])
        if (this.serverSettings.assistantModel && this.models.length && !this.models.includes(this.serverSettings.assistantModel)) {
          this.testOk = false
          this.testMessage += ' ' + this.$getString('MessageAssistantModelNotListed', [this.serverSettings.assistantModel])
        }
      } catch (error) {
        this.testOk = false
        this.testMessage = error.response?.data || error.message
      }
      this.testing = false
    }
  },
  mounted() {
    this.init()
  }
}
</script>
