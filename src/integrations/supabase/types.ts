export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.18"
  }
  public: {
    Tables: {
      atlas_ai_keys: {
        Row: {
          ciphertext: string
          created_at: string
          hint: string
          id: string
          iv: string
          key_id: string
          label: string | null
          model: string | null
          models: Json
          provider: string
          updated_at: string
          user_id: string
        }
        Insert: {
          ciphertext: string
          created_at?: string
          hint: string
          id?: string
          iv: string
          key_id: string
          label?: string | null
          model?: string | null
          models?: Json
          provider: string
          updated_at?: string
          user_id: string
        }
        Update: {
          ciphertext?: string
          created_at?: string
          hint?: string
          id?: string
          iv?: string
          key_id?: string
          label?: string | null
          model?: string | null
          models?: Json
          provider?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      atlas_ai_settings: {
        Row: {
          assistant: boolean | null
          background_key: string | null
          background_model: string | null
          deep_matching: boolean
          enabled: boolean
          fallback: boolean
          main_key: string | null
          model: string | null
          provider: string | null
          updated_at: string
          user_id: string
        }
        Insert: {
          assistant?: boolean | null
          background_key?: string | null
          background_model?: string | null
          deep_matching?: boolean
          enabled?: boolean
          fallback?: boolean
          main_key?: string | null
          model?: string | null
          provider?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          assistant?: boolean | null
          background_key?: string | null
          background_model?: string | null
          deep_matching?: boolean
          enabled?: boolean
          fallback?: boolean
          main_key?: string | null
          model?: string | null
          provider?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      atlas_collection_items: {
        Row: {
          acct: string
          actor_uri: string
          avatar_url: string | null
          collection_id: string
          created_at: string
          display_name: string | null
          id: string
          position: number
          profile_url: string | null
          state: string
        }
        Insert: {
          acct: string
          actor_uri: string
          avatar_url?: string | null
          collection_id: string
          created_at?: string
          display_name?: string | null
          id?: string
          position?: number
          profile_url?: string | null
          state?: string
        }
        Update: {
          acct?: string
          actor_uri?: string
          avatar_url?: string | null
          collection_id?: string
          created_at?: string
          display_name?: string | null
          id?: string
          position?: number
          profile_url?: string | null
          state?: string
        }
        Relationships: [
          {
            foreignKeyName: "atlas_collection_items_collection_id_fkey"
            columns: ["collection_id"]
            isOneToOne: false
            referencedRelation: "atlas_collections"
            referencedColumns: ["id"]
          },
        ]
      }
      atlas_collections: {
        Row: {
          created_at: string
          description: string | null
          discoverable: boolean
          id: string
          language: string | null
          name: string
          owner_id: string
          sensitive: boolean
          tag_name: string | null
          updated_at: string
        }
        Insert: {
          created_at?: string
          description?: string | null
          discoverable?: boolean
          id?: string
          language?: string | null
          name: string
          owner_id: string
          sensitive?: boolean
          tag_name?: string | null
          updated_at?: string
        }
        Update: {
          created_at?: string
          description?: string | null
          discoverable?: boolean
          id?: string
          language?: string | null
          name?: string
          owner_id?: string
          sensitive?: boolean
          tag_name?: string | null
          updated_at?: string
        }
        Relationships: []
      }
      atlas_content_filters: {
        Row: {
          action: string
          created_at: string
          except_following: boolean
          expansions: Json
          expires_at: string | null
          id: string
          kind: string
          places: string[]
          semantic: boolean
          text: string
          user_id: string
        }
        Insert: {
          action?: string
          created_at?: string
          except_following?: boolean
          expansions?: Json
          expires_at?: string | null
          id?: string
          kind: string
          places?: string[]
          semantic?: boolean
          text: string
          user_id: string
        }
        Update: {
          action?: string
          created_at?: string
          except_following?: boolean
          expansions?: Json
          expires_at?: string | null
          id?: string
          kind?: string
          places?: string[]
          semantic?: boolean
          text?: string
          user_id?: string
        }
        Relationships: []
      }
      atlas_push_devices: {
        Row: {
          auth: string
          created_at: string
          endpoint: string
          id: string
          last_ok_at: string | null
          p256dh: string
          enrollment_id: string
          ready: boolean
          reserved_at: string
          relay_id: string
          user_id: string
        }
        Insert: {
          auth: string
          created_at?: string
          endpoint: string
          id?: string
          last_ok_at?: string | null
          p256dh: string
          enrollment_id: string
          ready?: boolean
          reserved_at?: string
          relay_id: string
          user_id: string
        }
        Update: {
          auth?: string
          created_at?: string
          endpoint?: string
          id?: string
          last_ok_at?: string | null
          p256dh?: string
          enrollment_id?: string
          ready?: boolean
          reserved_at?: string
          relay_id?: string
          user_id?: string
        }
        Relationships: []
      }
      atlas_push_relays: {
        Row: {
          alerts: Json
          auth_secret: string
          created_at: string
          iv: string
          policy: string
          public_key: string
          relay_id: string
          sealed_private: string
          server_key: string | null
          grant_generation: string
          grant_sha256: string
          user_id: string
        }
        Insert: {
          alerts?: Json
          auth_secret: string
          created_at?: string
          iv: string
          policy?: string
          public_key: string
          relay_id: string
          sealed_private: string
          server_key?: string | null
          grant_generation: string
          grant_sha256: string
          user_id: string
        }
        Update: {
          alerts?: Json
          auth_secret?: string
          created_at?: string
          iv?: string
          policy?: string
          public_key?: string
          relay_id?: string
          sealed_private?: string
          server_key?: string | null
          grant_generation?: string
          grant_sha256?: string
          user_id?: string
        }
        Relationships: []
      }
      fedizen_connections: {
        Row: {
          access_token: string
          account_handle: string | null
          cache_generation: string
          client_id: string | null
          created_at: string
          scope: string
          user_id: string
        }
        Insert: {
          access_token: string
          account_handle?: string | null
          cache_generation?: string
          client_id?: string | null
          created_at?: string
          scope: string
          user_id: string
        }
        Update: {
          access_token?: string
          account_handle?: string | null
          cache_generation?: string
          client_id?: string | null
          created_at?: string
          scope?: string
          user_id?: string
        }
        Relationships: []
      }
      fedizen_oauth_apps: {
        Row: {
          client_id: string
          client_secret: string
          created_at: string
          redirect_uri: string
          scopes: string
        }
        Insert: {
          client_id: string
          client_secret: string
          created_at?: string
          redirect_uri: string
          scopes?: string
        }
        Update: {
          client_id?: string
          client_secret?: string
          created_at?: string
          redirect_uri?: string
          scopes?: string
        }
        Relationships: []
      }
      fedizen_oauth_states: {
        Row: {
          code_verifier: string
          created_at: string
          redirect_uri: string
          state: string
          user_id: string
        }
        Insert: {
          code_verifier: string
          created_at?: string
          redirect_uri: string
          state: string
          user_id: string
        }
        Update: {
          code_verifier?: string
          created_at?: string
          redirect_uri?: string
          state?: string
          user_id?: string
        }
        Relationships: []
      }
      profiles: {
        Row: {
          avatar_key: string | null
          bio: string | null
          created_at: string
          display_name: string | null
          featured_hashtags: string[]
          id: string
        }
        Insert: {
          avatar_key?: string | null
          bio?: string | null
          created_at?: string
          display_name?: string | null
          featured_hashtags?: string[]
          id: string
        }
        Update: {
          avatar_key?: string | null
          bio?: string | null
          created_at?: string
          display_name?: string | null
          featured_hashtags?: string[]
          id?: string
        }
        Relationships: []
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      atlas_push_reserve: {
        Args: { p_user_id: string; p_generation: string; p_hash: string; p_candidate: Json; p_device: Json; p_enrollment: string }
        Returns: Json
      }
      atlas_push_finish: {
        Args: { p_user_id: string; p_generation: string; p_hash: string; p_relay_id: string; p_server_key: string; p_alerts: Json; p_policy: string; p_device: Json; p_enrollment: string | null }
        Returns: boolean
      }
      atlas_push_remove: {
        Args: { p_user_id: string; p_endpoint: string | null; p_expected_relay?: string; p_expected_enrollment?: string }
        Returns: boolean
      }
      atlas_push_current_relay: {
        Args: { p_user_id: string; p_relay_id: string; p_generation: string; p_hash: string; p_enrollment?: string }
        Returns: boolean
      }
      atlas_push_current_devices: {
        Args: { p_user_id: string; p_relay_id: string; p_generation: string; p_hash: string }
        Returns: { id: string; endpoint: string; p256dh: string; auth: string; enrollment_id: string }[]
      }
      atlas_fedizen_grant_matches: {
        Args: { p_user_id: string; p_grant_sha256: string; p_generation: string }
        Returns: boolean
      }
      atlas_fedizen_budget_claim: {
        Args: { p_kind: string; p_class: string; p_limit?: number }
        Returns: { admitted: boolean; wait_ms: number }[]
      }
      atlas_fedizen_budget_cooldown: {
        Args: { p_kind: string; p_wait_ms: number }
        Returns: undefined
      }
      atlas_disconnect_fedizen_grant: {
        Args: { p_user_id: string; p_grant_sha256: string }
        Returns: boolean
      }
      atlas_disconnect_fedizen_grant_generation: {
        Args: { p_user_id: string; p_grant_sha256: string; p_generation: string }
        Returns: boolean
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {},
  },
} as const
